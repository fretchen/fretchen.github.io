/**
 * Read-only diagnostics: the S3/file state summary and recent run logs — the TS successor of
 * the former `scripts/run_local.py --diagnose`. Never writes.
 */
import type { KeyValueStore } from "@fretchen/agent-kit";
import { contentQueueSchema, insightsSchema, llmAnalysisSchema, performanceSchema } from "./models.js";
import { KEYS, loadModel } from "./store.js";
import { toDate } from "./utils.js";

const LOG_LIST_LIMIT = 30;
const LOG_SHOW = 5;

/** Renders the diagnose report (pure formatting over store reads). */
export async function diagnose(stateStore: KeyValueStore): Promise<string> {
  const out: string[] = [];

  const queue = await loadModel(stateStore, KEYS.queue, contentQueueSchema, {
    drafts: [],
    approved: [],
    published: [],
    rejected: [],
  });
  out.push("=== Content Queue ===");
  out.push(`  Pending:   ${(queue.drafts ?? []).length}`);
  out.push(`  Approved:  ${(queue.approved ?? []).length}`);
  out.push(`  Published: ${(queue.published ?? []).length}`);
  out.push(`  Rejected:  ${(queue.rejected ?? []).length}`);
  const upcoming = [...(queue.drafts ?? []), ...(queue.approved ?? [])]
    .filter((d) => d.scheduled_at)
    .sort((a, b) => toDate(a.scheduled_at!).getTime() - toDate(b.scheduled_at!).getTime())
    .slice(0, 5);
  if (upcoming.length > 0) {
    out.push("  Next scheduled:");
    for (const d of upcoming) {
      out.push(`    ${d.scheduled_at}  ${d.channel} [${d.status ?? "?"}] ${d.id}`);
    }
  }

  const insights = await loadModel(stateStore, KEYS.insights, insightsSchema, { social_metrics: {} });
  out.push("=== Insights ===");
  for (const [channel, m] of Object.entries(insights.social_metrics ?? {})) {
    out.push(`  ${channel}: ${m.followers ?? 0} followers`);
  }
  out.push(`  growth_opportunities: ${(insights.growth_opportunities ?? []).length}`);
  out.push(`  last_analysis: ${insights.last_analysis ?? "(never)"}`);

  const analysisRaw = await stateStore.get(KEYS.llmAnalysis);
  if (analysisRaw !== null) {
    const analysis = llmAnalysisSchema.parse(JSON.parse(analysisRaw));
    out.push("=== LLM Analysis ===");
    out.push(`  Pages for social: ${(analysis.best_pages_for_social ?? []).length}`);
    out.push(`  Growth opportunities: ${(analysis.growth_opportunities ?? []).length}`);
  }

  const perf = await loadModel(stateStore, KEYS.performance, performanceSchema, { posts: [] });
  out.push("=== Performance ===");
  out.push(`  Posts tracked: ${(perf.posts ?? []).length}`);
  const traffic = Object.entries(perf.page_traffic ?? {})
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5);
  if (traffic.length > 0) {
    out.push("  Top pages (trailing 30d):");
    for (const [path, hits] of traffic) {
      out.push(`    ${path}: ${hits}`);
    }
  }

  // Recent run logs (under the state prefix).
  const logKeys = (await stateStore.list("logs/")).sort().slice(-LOG_LIST_LIMIT);
  out.push("=== Recent run logs ===");
  if (logKeys.length === 0) {
    out.push("  (none)");
  }
  for (const key of logKeys.slice(-LOG_SHOW)) {
    const raw = await stateStore.get(key);
    if (raw === null) {
      continue;
    }
    try {
      const entry = JSON.parse(raw) as { timestamp?: string; status?: string; error?: string };
      out.push(
        `  ${key.replace(/^logs\//, "")}: ${entry.status ?? "?"}${entry.error ? ` — ${String(entry.error).slice(0, 120)}` : ""} (${entry.timestamp ?? ""})`,
      );
    } catch {
      out.push(`  ${key}: (unparseable)`);
    }
  }

  return out.join("\n");
}
