/**
 * Manual deep-dives: `npm run deepdive -- <vendor>` (file store) / `npm run deepdive:live`
 * (real S3) for the solar region, `npm run deepdive:fi -- <subject-slug>` for the finance
 * region. NOT a cron — run by hand.
 *
 * One harness, two regions: the config (finding contract, prompt, task message) selects the
 * region, the store keys follow (`ot/deepdives/<slug>/` vs `fi/deepdives/<slug>/`). A
 * deep-dive shares its region's catalog (`ot/findings.json` / `fi/findings.json` — dedupe by
 * advisory id/url makes the overlap safe, `firstSeen` survives) but writes its own artifacts
 * and never touches the window digest's latest.json. Findings are stamped `scope: "deepdive"`.
 * The run carries a persistent memory doc (`ot-internal/deepdives/<vendor:|fi-subject:><slug>/`,
 * via the agent kit's memory module) so repeated rounds continue where the last one stopped.
 *
 * FI subjects are gated by the registry (subjects.ts, the pendant to vendors.ts): a dossier
 * runs only for a declared subject — canonical name, kind (institution vs vendor) and aliases
 * live there. The seed differs by kind: banking software vendors get the deterministic NVD
 * harvest like solar; institutions are catalog-anchored (their recorded events) — there is
 * no CVE database for banks.
 */
import { createMemoryTool, loadMemory, memoryKey, renderMemory, saveMemory, type MemoryDoc } from "@fretchen/agent-kit";
import type { Finding as NoteFinding } from "@fretchen/notes";
import { isFlooredRun, lintVerdictJargon, runDigest, type MemoryBinding, type RunDigestResult } from "./digest.js";
import type { Buyer } from "./buyer.js";
import { fiConfig, otConfig, type DigestConfig } from "./digest-config.js";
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
import { FI_DEEPDIVE_PROMPT_MD } from "./fi-deepdive-prompt.generated.js";
import { fiSubject, type FiSubject } from "./subjects.js";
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

/** How many of a subject's recorded catalog events ride in an institution dossier's task
 *  message (oldest first — the dossier works chronologically). The task message says so
 *  when it truncates, exactly like the NVD seed page. */
export const KNOWN_EVENTS_PAGE = 40;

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

/** The subject's slug — the dossier's S3 folder name (`<region>/deepdives/<slug>/`). Single
 *  source: `vendorSlug` in vendors.ts; riskybitsatlas.eu maps catalog vendors to dossiers
 *  with the same rule. */
export const slug = vendorSlug;

/** One entry of the public deep-dive index (`ot/deepdives/index.json`,
 *  `fi/deepdives/index.json`) — anonymous bucket listing is disabled, so this pointer is how
 *  a reader finds the dossiers. */
export interface DeepdiveIndexEntry {
  slug: string;
  vendor: string;
  lastRun: string;
  /** The subject's class: solar dossiers are always vendors; FI distinguishes institutions
   *  (banks, PSPs, operators) from vendors (banking software, rails) — the two dimensions of
   *  the atlas's monographs. Optional: old entries render without it; the UI may chip it. */
  kind?: "vendor" | "institution";
  /** The editorial capability level (1-4) — solar: IEC 62443 SL-C, the realistic defense
   *  capability with this vendor; FI: the protection level for a typical DFI client
   *  institution around this subject (1 = highly exposed, 4 = well protected). Assessed in
   *  the deep-dive run (risky-bits-atlas DATA-CONTRACT.md). Optional: a run without an
   *  assessment keeps the subject's previous level (a renarrate never wipes the meter); the
   *  UI hides the meter when absent. */
  level?: 1 | 2 | 3 | 4;
  /** The ONE cited sentence justifying the level, emitted in the same final answer as the
   *  level so the pair never drifts (risky-bits-atlas DATA-CONTRACT.md). Pair-bound to
   *  `level`: a re-run WITH a level overwrites both (an absent reason is a wipe, never a new
   *  level with the old reason); a re-run WITHOUT one keeps both. Capped at 300 chars at
   *  ingest, like the finding fields. */
  levelReason?: string;
}

/** The deep-dive index key per region — one index per region, no cross-contamination. */
export const deepdiveIndexKey = (region: DeepdiveRegion): string => `${region}/deepdives/index.json`;
export const DEEPDIVES_INDEX_KEY = deepdiveIndexKey("ot");

/** The levelReason's length guide (risky-bits-atlas DATA-CONTRACT.md): ONE sentence,
 *  ~300 chars. Warn-only at ingest — never sliced, exactly like advisoryReason in digest.ts. */
export const LEVEL_REASON_MAX_CHARS = 300;

/** Upsert one subject's entry into its region's public index — fresh read-modify-write
 *  (WAL-style). The assessment PAIR moves together: a run WITHOUT a valid level keeps the
 *  subject's previous pair (a renarrate never wipes the meter or its reason); a run WITH one
 *  supersedes the pair, an absent reason being a wipe. */
export async function upsertDeepdiveIndex(
  store: KeyValueStore,
  entry: DeepdiveIndexEntry,
  indexKey: string = DEEPDIVES_INDEX_KEY,
): Promise<DeepdiveIndexEntry[]> {
  const raw = await store.get(indexKey);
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
  await store.put(indexKey, JSON.stringify(next, null, 2) + "\n", STORE_PUT_OPTS);
  return next;
}

/** The regions with deep-dives: solar (PV vendors, NVD-seeded) and finance (registry-gated
 *  subjects, kind-dependent seed). */
export type DeepdiveRegion = "ot" | "fi";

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

/** The FI deep-dive config — the fi finding contract with the subject's kind framing. ${SUBJECT}
 *  and ${SUBJECT_KIND} are resolved here (config-build time); ${KNOWN}/${MEMORY} stay for
 *  fillPrompt. The vendor is stamped from the registry's canonical name, never the raw slug. */
export function fiDeepdiveConfig(subject: { slug: string } & FiSubject): DigestConfig {
  return {
    ...fiConfig,
    id: "fi",
    title: `FI Deep-Dive: ${subject.name}`,
    windowDays: 0,
    scope: "deepdive",
    vendor: subject.name,
    fillPrompt: (today, known, memory) =>
      fillPrompt(
        FI_DEEPDIVE_PROMPT_MD.replaceAll("${SUBJECT}", subject.name).replaceAll("${SUBJECT_KIND}", subject.kind),
        today,
        0,
        known,
        memory,
      ),
    taskMessage: (asOf, { candidates }) =>
      `Compile the all-time (2019–${asOf}) security dossier of ${subject.name} — a ${subject.kind} of the financial system. ` +
      `Work through the seed block below (verify each candidate with fetch_url, report verified findings with report_finding), ` +
      `and research beyond it year by year (regulator and central-bank statements, CERT advisories, research reports, press). ` +
      `Seed block:\n${candidates ?? "none"}`,
  };
}

export interface DeepdiveOpts {
  privateKey?: string;
  buyer?: Buyer;
  store?: KeyValueStore;
  now?: Date;
  asOf?: string;
  /** Which region's catalog and dossier keys the run writes — "ot" (PV vendors) is the
   *  default and keeps the historical signature; "fi" gates the subject through the registry
   *  (subjects.ts) and picks the kind-dependent seed. */
  region?: DeepdiveRegion;
  /** Skip the NVD seed fetch (tests). */
  seedCves?: VendorCve[];
  /** Narrative-only rerun (`npm run renarrate -- deepdive <vendor>` / `renarrate:fi`): no
   *  research, no seed — formulate from the latest stored dossier run's notes + findings. */
  narrateOnly?: boolean;
}

export async function runDeepdive(subjectArg: string, opts: DeepdiveOpts = {}): Promise<RunDigestResult> {
  // split the deep-dive-only flags off the forwarded run opts (narrateOnly there is the state object)
  const { region = "ot", narrateOnly: narrateFlag, seedCves, ...runOpts } = opts;
  const store = runOpts.store ?? defaultStore;
  // The subject: solar vendors pass their name (slugged here); FI subjects pass the registry
  // slug — the gate throws for undeclared subjects, so every dossier has canonical spelling,
  // kind and aliases (subjects.ts, the pendant to vendors.ts).
  const subject =
    region === "fi" ? fiSubject(subjectArg) : { slug: slug(subjectArg), name: subjectArg, kind: "vendor" as const };
  const regionKeys = storeKeys(region);
  const deepKeys = {
    storeKey: regionKeys.storeKey, // the region's SHARED catalog
    latestKey: `${region}/deepdives/${subject.slug}/latest.json`,
    digestJsonKey: (runAt: string) => `${region}/deepdives/${subject.slug}/${runAt.replaceAll(":", "-")}.json`,
    digestMdKey: (runAt: string) => `${region}/deepdives/${subject.slug}/${runAt.replaceAll(":", "-")}.md`,
  };

  const prev: OtStore = await loadStore(store, regionKeys.storeKey);

  // Persistent memory: load, bind the free update_memory tool (WAL via the kit), render for ${MEMORY}.
  const memId = region === "fi" ? `fi-subject:${subject.slug}` : `vendor:${subject.slug}`;
  const memKey = memoryKey("ot-internal/deepdives/", memId);
  const prevMem = await loadMemory<VendorMemory>(store, memKey);
  const { tool, commit } = createMemoryTool<VendorMemory>({
    store,
    key: memKey,
    entity: memId,
    now: () => (runOpts.now ?? new Date()).toISOString(),
    merge: mergeVendorMemory,
    description:
      `Update the persistent deep-dive memory for ${subject.name} (sourcesChecked, queriesTried, openThreads, facts, candidatesDone). ` +
      "Written through immediately and read back on the next deep-dive round — free.",
  });
  const memory: MemoryBinding = { tool, commit, rendered: renderMemory(prevMem) };

  // Seed: banking software vendors (and the whole solar region) get the deterministic NVD
  // backbone since 2019, minus what the catalog already knows; institutions have no CVE
  // database — their recorded catalog events are the anchor instead. (narrateOnly: no seed —
  // the wrap-up formulates from the stored run, no research.)
  const useNvdSeed = subject.kind === "vendor";
  const seed = narrateFlag ? [] : useNvdSeed ? (seedCves ?? (await fetchVendorCves(subject.name))) : [];
  const knownIds = new Set(
    prev.findings
      .filter((f) => (f.vendor ?? "").toLowerCase().includes(subject.name.toLowerCase()))
      .flatMap((f) => f.cveIds ?? []),
  );
  const remaining = seed.filter((c) => !knownIds.has(c.id));
  // Page the NVD seed by position in the FULL seed list (wrapping at the end): only
  // SEED_PAGE_SIZE candidates go into this round's task message, already-known ones filtered
  // out — the offset is persisted in the memory doc after the run, so the next round continues.
  const seedOffset = (prevMem?.data.seedOffset ?? 0) % Math.max(seed.length, 1);
  const page = seed.slice(seedOffset, seedOffset + SEED_PAGE_SIZE).filter((c) => !knownIds.has(c.id));
  const allEvents = prev.findings
    .filter((f) => (f.vendor ?? "").toLowerCase().includes(subject.name.toLowerCase()))
    .map((f) => ({ date: f.date, title: f.title, url: f.url }))
    .sort((a, b) => a.date.localeCompare(b.date));
  const knownEvents = allEvents.slice(0, KNOWN_EVENTS_PAGE);
  const candidates = useNvdSeed
    ? renderCandidates(page) +
      `\n(seed page: ${page.length} shown of ${remaining.length} remaining, offset ${seedOffset} — the next round continues after this page)`
    : `Known events already in the catalog for ${subject.name} (deepen their context — what led up to them, what followed; ` +
      `re-report only with materially new facts):\n` +
      (knownEvents.map((e) => `- ${e.date} — ${e.title} (${e.url})`).join("\n") ||
        "- (none yet — a fresh dossier; search year by year from 2019)") +
      (allEvents.length > knownEvents.length
        ? `\n(${knownEvents.length} oldest of ${allEvents.length} recorded events shown — research beyond the list year by year)`
        : "");

  console.log(
    `deepdive ${region}/${subject.slug}: ${
      useNvdSeed
        ? `seed ${seed.length} CVEs, ${remaining.length} remaining after catalog`
        : `catalog-anchored, ${knownEvents.length} of ${allEvents.length} known events`
    }, memory rounds ${prevMem?.rounds ?? 0}${narrateFlag ? " — NARRATE-ONLY (no research)" : ""}`,
  );
  // Narrative-only rerun: formulate from the latest stored dossier run's notes + findings.
  let narrateOnly: { notes: NoteFinding[]; findings: DigestFinding[] } | undefined;
  if (narrateFlag) {
    const latestRaw = await store.get(deepKeys.latestKey);
    if (!latestRaw) {
      throw new Error(`no stored deep-dive run for "${region}/${subject.slug}" — run deepdive first`);
    }
    let latest: OtLatest;
    try {
      latest = JSON.parse(latestRaw) as OtLatest;
    } catch {
      throw new Error(
        `dossier pointer ${deepKeys.latestKey} is not valid JSON — re-run the deep-dive (not renarrate) to republish`,
      );
    }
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
      knownVendor: subject.name,
      narrateOnly,
    },
    region === "fi" ? fiDeepdiveConfig(subject) : deepdiveConfig(subject.name),
  );
  // The assessment PAIR from the final answer (risky-bits-atlas DATA-CONTRACT.md) — solar
  // calls it SL-C, FI protection; both are the same 1-4 capability meter with the same rules.
  // Tolerate the string form models emit for the level, reject everything else. The pair
  // moves together — a valid level supersedes the previous pair (an absent or invalid reason
  // is a wipe, never a new level with the old reason); a run without a valid level keeps the
  // subject's previous pair (a renarrate never wipes the meter); a lone reason without a
  // level is ignored — a reason without a level is meaningless.
  const answer = result.answer as { level?: unknown; levelReason?: unknown };
  const level = ([1, 2, 3, 4] as const).find((n) => answer.level === n || answer.level === String(n));
  const levelReason =
    typeof answer.levelReason === "string" && answer.levelReason.trim().length > 0
      ? answer.levelReason.trim()
      : undefined;
  if (levelReason !== undefined && levelReason.length > LEVEL_REASON_MAX_CHARS) {
    console.warn(
      `deep-dive levelReason is ${levelReason.length} chars — the guide is ${LEVEL_REASON_MAX_CHARS} (published as-is)`,
    );
  }
  lintVerdictJargon("levelReason", levelReason);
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
    await upsertDeepdiveIndex(
      store,
      {
        slug: subject.slug,
        vendor: subject.name,
        kind: subject.kind,
        lastRun: result.artifact.runAt,
        ...(level !== undefined ? { level, levelReason } : {}),
      },
      deepdiveIndexKey(region),
    );
  }
  // The key output's fate, always one line in the run log.
  const axisName = region === "fi" ? "Protection" : "SL-C";
  console.log(
    `deep-dive assessment: ${
      level !== undefined
        ? `${axisName} ${level} — ${levelReason}`
        : isFlooredRun(result.artifact.stoppedAt)
          ? `none (run ${result.artifact.stoppedAt} — previous kept)`
          : "none emitted (model omitted it — previous kept)"
    }`,
  );
  if (narrateFlag) {
    return result; // no research happened — the seed page must not advance
  }
  // Advance the NVD seed page in the memory doc (fresh read-modify-write — the agent's own
  // update_memory commits during the run must not be clobbered). Institutions have no paged
  // seed (empty seed), so this is a no-op for them.
  const memAfter: MemoryDoc<VendorMemory> =
    (await loadMemory<VendorMemory>(store, memKey)) ?? ((await memory.commit({})) as MemoryDoc<VendorMemory>);
  memAfter.data.seedOffset = seedOffset + page.length; // wraps at the next run
  memAfter.data.seedTotal = seed.length;
  await saveMemory(store, memKey, memAfter);
  return result;
}

export type { MemoryDoc };
