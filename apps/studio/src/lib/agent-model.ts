import type { AgentProvider, AgentProviderStatus } from "@arch/agent";

export type ModelChoice = { provider: AgentProvider; model: string };

/** A thread's saved model wins over the default. A project's last request is only a suggestion. */
export function roundModel(
  ready: AgentProviderStatus[],
  preference?: ModelChoice,
  saved?: (ModelChoice & {locked: boolean}) | null,
  chosen?: ModelChoice,
): ModelChoice | undefined {
  const available = (choice?: ModelChoice | null) => choice && ready.some(
    item => item.provider === choice.provider && item.models.some(model => model.id === choice.model),
  ) ? choice : undefined;
  const selection = available(chosen) ?? (saved?.locked ? available(saved) : available(preference) ?? available(saved));
  if (selection) return selection;
  // Keep unverified custom providers usable, but prefer a confirmed login on first run.
  const verified = ready.filter(item => item.authenticated);
  const candidates = verified.length ? verified : ready;
  for (const item of candidates) {
    const current = item.models.find(model => !model.legacy);
    if (current) return {provider: item.provider, model: current.id};
  }
  const first = candidates[0];
  return first?.models[0] ? {provider: first.provider, model: first.models[0].id} : undefined;
}
