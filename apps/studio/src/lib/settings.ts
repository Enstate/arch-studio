import type { AgentProvider, AgentProviderStatus } from "@arch/agent";
import { isCancelledError, type QueryClient, queryOptions } from "@tanstack/react-query";
import { useMemo, useSyncExternalStore } from "react";
import type { ModelChoice } from "./agent-model";
import { agentProviders } from "./server";

export const settingsSections = ["general", "appearance", "agents", "about"] as const;
export type SettingsSection = (typeof settingsSections)[number];

export const agentProvidersQuery = queryOptions({queryKey: ["studio-agent-providers"], queryFn: () => agentProviders({data: {refresh: false}}), staleTime: 30_000});
/** Checks the agents again now, skipping the server's 30-second cache, after a change such as an install. */
export async function refreshAgentProviders(queryClient: QueryClient, source: "manual" | "setup" = "manual") {
  const key = agentProvidersQuery.queryKey;
  try {
    // A check started before sign-in can still report the old account.
    if (source === "setup") await queryClient.cancelQueries({queryKey: [...key, "manual"], exact: true});
    // Login and cancel (or code submission) resolve together. Share one fresh CLI probe.
    const providers = await queryClient.fetchQuery({
      queryKey: [...key, source],
      queryFn: () => agentProviders({data: {refresh: true}}),
      staleTime: 0,
      gcTime: 0,
      retry: false,
    });
    await queryClient.cancelQueries({queryKey: key, exact: true});
    queryClient.setQueryData(key, providers);
  } catch (error) {
    if (!isCancelledError(error)) await queryClient.invalidateQueries({queryKey: key, exact: true});
  }
}

const listeners = new Set<() => void>();
const notify = () => {for (const listener of listeners) listener();};
function subscribe(listener: () => void) {
  listeners.add(listener);
  window.addEventListener("storage", listener);
  return () => {listeners.delete(listener); window.removeEventListener("storage", listener);};
}

// Settings open over the current project, so closing them returns to the same place.
let openSection: SettingsSection | null = null;
let initialAgent: AgentProvider | undefined;
export function openSettings(section: SettingsSection = "general", provider?: AgentProvider) {
  openSection = section;
  initialAgent = provider;
  notify();
}
export const initialAgentSettings = () => initialAgent;
export function closeSettings() {openSection = null; notify();}
export const useSettingsSection = () => useSyncExternalStore(subscribe, () => openSection, () => null);
// The desktop app menu's Settings item (Cmd/Ctrl+,).
if (typeof window !== "undefined") window.archDesktop?.onOpenSettings?.(() => openSettings());

const disabledKey = "arch-disabled-agents";
let disabledRaw: string | null = null;
let disabledValue: AgentProvider[] = [];
function disabledAgents(): AgentProvider[] {
  const raw = localStorage.getItem(disabledKey);
  if (raw !== disabledRaw) {
    disabledRaw = raw;
    try {
      const value: unknown = JSON.parse(raw ?? "[]");
      disabledValue = Array.isArray(value) ? value.filter((item): item is AgentProvider => item === "claude" || item === "codex") : [];
    } catch {disabledValue = [];}
  }
  return disabledValue;
}
/** Agents switched off in Settings stay out of the model menu for new conversations. */
export function useDisabledAgents() {
  const disabled = useSyncExternalStore(subscribe, disabledAgents, () => disabledValue);
  const setAgentEnabled = (provider: AgentProvider, enabled: boolean) => {
    localStorage.setItem(disabledKey, JSON.stringify(enabled ? disabled.filter(item => item !== provider) : [...new Set([...disabled, provider])]));
    notify();
  };
  return {disabled, setAgentEnabled};
}

/** An agent can start a round when its CLI runs, it isn't signed out and it reports models. */
export const agentRunnable = (status: AgentProviderStatus) => status.installed && status.authenticated !== false && status.issue !== "failed" && status.issue !== "launcher-only" && status.models.length > 0;

const defaultModelKey = "arch-default-model";
const storedModel = () => localStorage.getItem(defaultModelKey);
export function useDefaultModel() {
  const raw = useSyncExternalStore(subscribe, storedModel, () => null);
  const preference = useMemo((): ModelChoice | undefined => {
    if (!raw) return;
    try {
      const value = JSON.parse(raw);
      if ((value?.provider === "claude" || value?.provider === "codex") && typeof value.model === "string")
        return {provider: value.provider, model: value.model};
    } catch { /* Ignore a malformed local preference. */ }
  }, [raw]);
  const chooseDefault = (choice: ModelChoice) => {
    localStorage.setItem(defaultModelKey, JSON.stringify(choice));
    notify();
  };
  return {preference, chooseDefault};
}
