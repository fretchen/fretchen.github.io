/**
 * Loads the growth system prompt from its markdown source: `prompts/growth.md` is the source
 * of truth, `prompt.generated.ts` the compiled copy the toolchain can bundle, and
 * test/prompt.test.ts keeps the two in sync.
 *
 * Placeholders in the markdown are literal text (`${TODAY}`, `${STRATEGY}`, `${PLAN}`) and
 * are filled here at call time.
 */
import type { ContentPlan, Strategy } from "./models.js";

export function fillPrompt(template: string, today: string, strategyBlock: string, planBlock: string): string {
  return template
    .replaceAll("${TODAY}", today)
    .replaceAll("${STRATEGY}", strategyBlock)
    .replaceAll("${PLAN}", planBlock);
}

/** Renders the strategy object as the prompt's strategy block. */
export function strategyBlock(strategy: Strategy): string {
  return [
    `Website: ${strategy.website_url}`,
    `Content pillars: ${(strategy.content_pillars ?? []).join(", ")}`,
    `Channels: ${(strategy.channels ?? []).join(", ")}`,
    `Tone: ${strategy.tone}`,
    `Target audience: ${strategy.target_audience}`,
  ].join("\n");
}

/** Renders the content plan as the prompt's plan block (one line per item). */
export function planBlock(plan: ContentPlan): string {
  const items = plan.items ?? [];
  if (items.length === 0) {
    return "(the pipeline is full — no new pages planned this week; still produce the insights)";
  }
  return items
    .map(
      (i) =>
        `- ${i.page_url} | title: ${i.page_title} | channel: ${i.channel} | scheduled_at: ${i.scheduled_at} | summary: ${i.page_description}`,
    )
    .join("\n");
}
