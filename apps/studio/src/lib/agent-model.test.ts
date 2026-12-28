import type { AgentProviderStatus } from "@arch/agent";
import { expect, test } from "bun:test";
import { roundModel } from "./agent-model";

const opus = {provider: "claude", model: "claude-opus-5-6"} as const;
const astra = {provider: "codex", model: "gpt-6.3-astra"} as const;
const previous = {provider: "claude", model: "claude-opus-5-5"} as const;
const ready: AgentProviderStatus[] = [opus, astra].map(({provider, model}) => ({
  provider, authenticated: true, installed: true, account: null, issue: null, warnings: [],
  version: null, executable: null, checkedAt: "",
  models: [model, ...(provider === "claude" ? [previous.model] : [])].map(id => ({id, label: id, settings: [], legacy: id === previous.model})),
}));

test("a new conversation prefers the chosen default over the project's last request", () => {
  const recent = {...previous, locked: false};
  expect(roundModel(ready, astra, recent)).toEqual(astra);
  expect(roundModel(ready, undefined, recent)).toEqual(recent);
  expect(roundModel(ready, astra, recent, opus)).toEqual(opus);
});

test("saved sessions retain their own model, and unavailable preferences fall back to a current model", () => {
  const saved = {...previous, locked: true};
  expect(roundModel(ready, astra, saved)).toEqual(saved);
  expect(roundModel(ready.slice(0, 1), astra)).toEqual(opus);
  expect(roundModel([], astra)).toBeUndefined();
});

test("a confirmed subscription wins automatic selection without hiding custom providers", () => {
  const unverified = {...ready[0]!, authenticated: null};
  expect(roundModel([unverified, ready[1]!])).toEqual(astra);
  expect(roundModel([unverified], undefined)).toEqual(opus);
  expect(roundModel([unverified, ready[1]!], opus)).toEqual(opus);
});
