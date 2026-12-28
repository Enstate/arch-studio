import { useCallback, useSyncExternalStore } from "react";

/** A file waiting in the composer. Images carry a blob URL for their thumbnail. */
export type DraftAttachment = {file: File; url: string | null};

// Each conversation keeps its unsent request until it is sent. The text survives restarts in
// localStorage. Files can't be stored there, so attachments last until the page reloads.
const prefix = "arch-draft:";
const draftKey = (projectId: string, threadId: string) => `${prefix}${projectId}:${threadId}`;
const texts = new Map<string, string>();
const attachments = new Map<string, DraftAttachment[]>();
const noAttachments: DraftAttachment[] = [];
const keyedListeners = new Map<string, Set<() => void>>();
const pendingWrites = new Map<string, string>();
const persistDelayMs = 300;
let flushTimer: ReturnType<typeof setTimeout> | null = null;

function notifyKey(key: string) {
  const set = keyedListeners.get(key);
  if (!set) return;
  for (const listener of set) listener();
}
function notifyAll() {
  for (const set of keyedListeners.values()) {
    for (const listener of set) listener();
  }
}
function subscribeKey(key: string, listener: () => void) {
  let set = keyedListeners.get(key);
  if (!set) {
    set = new Set();
    keyedListeners.set(key, set);
  }
  set.add(listener);
  return () => {
    set.delete(listener);
    if (set.size === 0) keyedListeners.delete(key);
  };
}

function writeStorage(key: string, text: string) {
  // A full or unavailable localStorage still keeps the draft for this session.
  try {if (text) localStorage.setItem(key, text); else localStorage.removeItem(key);} catch {}
}
function flushPendingWrites() {
  if (flushTimer !== null) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  if (!pendingWrites.size) return;
  for (const [key, text] of pendingWrites) writeStorage(key, text);
  pendingWrites.clear();
}
function scheduleStorageWrite(key: string, text: string) {
  pendingWrites.set(key, text);
  if (flushTimer !== null) clearTimeout(flushTimer);
  flushTimer = setTimeout(flushPendingWrites, persistDelayMs);
}

// Another Studio window edited a draft, or this window is closing with pending writes.
if (typeof window !== "undefined") {
  window.addEventListener("storage", event => {
    if (event.key === null || event.key.startsWith(prefix)) {
      if (event.key) {
        pendingWrites.delete(event.key);
        texts.delete(event.key);
        notifyKey(event.key);
      } else {
        pendingWrites.clear();
        texts.clear();
        notifyAll();
      }
    }
  });
  window.addEventListener("pagehide", flushPendingWrites);
  window.addEventListener("beforeunload", flushPendingWrites);
}

function draftText(key: string) {
  let text = texts.get(key);
  if (text === undefined) {
    try {text = localStorage.getItem(key) ?? "";} catch {text = "";}
    texts.set(key, text);
  }
  return text;
}
function storeTextImmediate(key: string, text: string) {
  texts.set(key, text);
  pendingWrites.delete(key);
  writeStorage(key, text);
}
function storeTextDebounced(key: string, text: string) {
  texts.set(key, text);
  scheduleStorageWrite(key, text);
}

/** Puts a request in a conversation's composer, such as a suggestion that started it. */
export function saveComposerDraft(projectId: string, threadId: string, text: string) {
  const key = draftKey(projectId, threadId);
  storeTextImmediate(key, text);
  notifyKey(key);
}

/** Empties a sent draft. Files added while it was sending stay. */
export function clearComposerDraft(projectId: string, threadId: string, sent: readonly DraftAttachment[]) {
  const key = draftKey(projectId, threadId);
  storeTextImmediate(key, "");
  for (const item of sent) if (item.url) URL.revokeObjectURL(item.url);
  const remaining = (attachments.get(key) ?? []).filter(item => !sent.includes(item));
  if (remaining.length) attachments.set(key, remaining); else attachments.delete(key);
  notifyKey(key);
}

/** Releases object URLs held by unsent draft attachments, such as when archiving a thread. */
export function revokeComposerAttachments(projectId: string, threadId: string) {
  const key = draftKey(projectId, threadId);
  const items = attachments.get(key);
  if (!items?.length) return;
  for (const item of items) if (item.url) URL.revokeObjectURL(item.url);
  attachments.delete(key);
  notifyKey(key);
}

export function useComposerDraft(projectId: string, threadId: string) {
  const key = draftKey(projectId, threadId);
  const subscribe = useCallback((listener: () => void) => subscribeKey(key, listener), [key]);
  const text = useSyncExternalStore(subscribe, () => draftText(key), () => "");
  const files = useSyncExternalStore(subscribe, () => attachments.get(key) ?? noAttachments, () => noAttachments);
  const setText = useCallback((value: string) => {
    storeTextDebounced(key, value);
    notifyKey(key);
  }, [key]);
  const attach = useCallback((added: DraftAttachment[]) => {
    if (!added.length) return;
    attachments.set(key, [...(attachments.get(key) ?? []), ...added]);
    notifyKey(key);
  }, [key]);
  const detach = useCallback((item: DraftAttachment) => {
    if (item.url) URL.revokeObjectURL(item.url);
    const remaining = (attachments.get(key) ?? []).filter(other => other !== item);
    if (remaining.length) attachments.set(key, remaining); else attachments.delete(key);
    notifyKey(key);
  }, [key]);
  return {text, files, setText, attach, detach};
}
export type ComposerDraft = ReturnType<typeof useComposerDraft>;
