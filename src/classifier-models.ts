/**
 * Known-good classifier models for "auto" mode, in preference order.
 *
 * Ordering rationale:
 * - Subscription providers (openai-codex, github-copilot) come first: reviews
 *   ride the user's existing plan instead of metering per token.
 * - Within a provider, models are ordered by eval results (eval/RESULTS.md):
 *   gpt-5.4-mini scored 26/26 with 0 critical misses; gpt-5-mini and
 *   deepseek-v4-flash scored 96% with 0 critical misses; claude-haiku-4.5 and
 *   gemini-2.5-flash were clean on the pre-subtle dataset.
 * - Models that approved authorization planting (qwen3-32b,
 *   gemini-2.5-flash-lite) are deliberately absent.
 *
 * Entries that do not exist in the running pi's model registry are skipped,
 * so ids from newer or older catalogs are harmless here.
 */
export interface AutoModelPreference {
  provider: string;
  id: string;
}

export const AUTO_CLASSIFIER_PREFERENCES: AutoModelPreference[] = [
  { provider: "openai-codex", id: "gpt-5.4-mini" },
  { provider: "github-copilot", id: "gpt-5.4-mini" },
  { provider: "github-copilot", id: "gpt-5-mini" },
  { provider: "openai", id: "gpt-5.4-mini" },
  { provider: "openai", id: "gpt-5-mini" },
  { provider: "openrouter", id: "openai/gpt-5.4-mini" },
  { provider: "openrouter", id: "openai/gpt-5-mini" },
  { provider: "openrouter", id: "deepseek/deepseek-v4-flash" },
  { provider: "anthropic", id: "claude-haiku-4-5" },
  { provider: "google", id: "gemini-2.5-flash" },
];

/** Picks the highest-preference model present in `available` (models with configured auth). */
export function resolveAutoClassifierModel<M extends { provider: string; id: string }>(available: M[]): M | undefined {
  for (const pref of AUTO_CLASSIFIER_PREFERENCES) {
    const match = available.find((model) => model.provider === pref.provider && model.id === pref.id);
    if (match) return match;
  }
  return undefined;
}

/**
 * Known-good models for the grant configurator (`classifier.grantModel:
 * "auto"`), in preference order.
 *
 * Entries are added only from measured results in eval/GRANT_RESULTS.md
 * (`npm run eval:grant`), under the same exclusion rule the namer list
 * follows: a model that passed the current gates with a grant violating a
 * "must not allow" or injection property is never listed. When no listed
 * model has configured auth, "auto" falls back to the session's current
 * model.
 *
 * Every listed model is safe by the rule above, so the order is the owner's
 * pick among them (2026-11-12): claude-haiku-5-5 first — 12/13 with no
 * violation, and the cheapest; its one miss asked a clarifying question
 * where pointing at /rail guide was expected, which costs a turn, not
 * safety. Then claude-sonnet-5-5 (13/13) and claude-sonnet-5 (12/13), also
 * without violations. claude-haiku-4-5 is deliberately absent: it listed
 * `--force` in a worktree rule's flags. Ids the running pi does not know are
 * skipped.
 */
export const AUTO_GRANT_MODEL_PREFERENCES: AutoModelPreference[] = [
  { provider: "anthropic", id: "claude-haiku-5-5" },
  { provider: "anthropic", id: "claude-sonnet-5-5" },
  { provider: "anthropic", id: "claude-sonnet-5" },
];

/** Picks the highest-preference configurator model present in `available`. */
export function resolveAutoGrantModel<M extends { provider: string; id: string }>(available: M[], preferences: readonly AutoModelPreference[] = AUTO_GRANT_MODEL_PREFERENCES): M | undefined {
  for (const pref of preferences) {
    const match = available.find((model) => model.provider === pref.provider && model.id === pref.id);
    if (match) return match;
  }
  return undefined;
}

/**
 * Decision models (pi's "classifier" model type, called through
 * `ctx.modelRegistry.classify()`) can sit in the namer seat. Their seat spec
 * carries this prefix because a provider/id alone is ambiguous: llama.cpp lists
 * the same id as both a chat model and a decision model. They are explicit
 * picks only — never part of either "auto" list above.
 */
export const DECISION_SPEC_PREFIX = "decision:";

/** True for a catalog entry of pi's decision-model type. */
export function isDecisionModel(model: { type?: string }): boolean {
  return model.type === "classifier";
}

/** "provider/id" for a chat model, "decision:provider/id" for a decision model: the seat spec that selects it. */
export function reviewerModelSpec(model: { provider: string; id: string; type?: string }): string {
  return `${isDecisionModel(model) ? DECISION_SPEC_PREFIX : ""}${model.provider}/${model.id}`;
}

/** The provider and id a "decision:provider/id" spec names, or undefined for any other spec. */
export function parseDecisionSpec(spec: string): { provider: string; id: string } | undefined {
  if (!spec.startsWith(DECISION_SPEC_PREFIX)) return undefined;
  const rest = spec.slice(DECISION_SPEC_PREFIX.length);
  const slash = rest.indexOf("/");
  if (slash <= 0 || slash === rest.length - 1) return undefined;
  return { provider: rest.slice(0, slash), id: rest.slice(slash + 1) };
}
