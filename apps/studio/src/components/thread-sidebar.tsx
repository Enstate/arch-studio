import { threadTitle } from "../lib/thread-title";
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuSeparator, ContextMenuSub, ContextMenuSubContent, ContextMenuSubTrigger, ContextMenuTrigger } from "@arch/ui/components/context-menu";
import { Popover, PopoverContent, PopoverTrigger } from "@arch/ui/components/popover";
import { cn } from "@arch/ui/lib/utils";
import { AlarmClockIcon, AlarmClockOffIcon, ArchiveRestoreIcon, CheckIcon, ChevronDownIcon, CircleCheckIcon, CircleDashedIcon, Undo2Icon } from "lucide-react";
import { type ReactNode, memo, useCallback, useMemo, useRef, useState } from "react";
import type { StudioThread } from "../lib/model";
import type { studioText } from "../lib/messages";
import { type StudioFormat, relativeTime, useStudioFormat } from "../lib/locale";
import { ClaudeIcon, OpenAIIcon } from "./model-picker";

// Ported from T3 Code's SidebarV2, Sidebar.logic, Sidebar.snooze and threadSettled
// (apps/web/src/components and packages/client-runtime, MIT).

type Copy = typeof studioText.en;
const autoSettleDays = 3;
const time = (value: string | null | undefined) => value ? Date.parse(value) : 0;
const lastActivity = (thread: StudioThread) => Math.max(time(thread.latestRequestAt), time(thread.latestCompletedAt), time(thread.createdAt));

/** A snoozed thread wakes early when it needs the user: an approval, a failure or a finished round. */
function wokeAt(thread: StudioThread) {
  if (!thread.snoozedAt) return null;
  if (thread.status === "waiting") return Date.now();
  return time(thread.latestCompletedAt) > time(thread.snoozedAt) ? time(thread.latestCompletedAt) : null;
}
export function threadSnoozed(thread: StudioThread, now: number) {
  return time(thread.snoozedUntil) > now && wokeAt(thread) === null;
}
export function threadSettled(thread: StudioThread, now: number) {
  if (thread.status === "waiting" || thread.status === "working") return false;
  if (thread.settledOverride === "settled") return true;
  if (thread.settledOverride === "active") return false;
  return now - lastActivity(thread) > autoSettleDays * 24 * 60 * 60 * 1000;
}
function threadUnread(thread: StudioThread) {
  return !!thread.latestCompletedAt && !!thread.lastVisitedAt && time(thread.latestCompletedAt) > time(thread.lastVisitedAt);
}
function threadWoke(thread: StudioThread) {
  const woke = wokeAt(thread);
  return woke !== null && time(thread.snoozedUntil) > 0 && (!thread.lastVisitedAt || time(thread.lastVisitedAt) < woke);
}

function duration(since: string | null, now: number, format: StudioFormat) {
  const seconds = Math.max(0, Math.floor((now - time(since)) / 1000));
  if (seconds < 60) return format.duration(seconds, "second");
  if (seconds < 3600) return format.duration(Math.floor(seconds / 60), "minute");
  return `${format.duration(Math.floor(seconds / 3600), "hour")} ${format.duration(Math.floor((seconds % 3600) / 60), "minute")}`;
}

/** Snooze presets from T3 Code: an hour, this evening, tomorrow morning, next Monday. */
export function snoozePresets(t: Copy, now = new Date()) {
  const at = (date: Date, hours: number) => {const next = new Date(date); next.setHours(hours, 0, 0, 0); return next;};
  const presets = [{label: t.snoozeHour, until: new Date(now.getTime() + 60 * 60 * 1000)}];
  const evening = at(now, 18);
  if (evening.getTime() - now.getTime() > 60 * 60 * 1000) presets.push({label: t.snoozeEvening, until: evening});
  const tomorrow = at(new Date(now.getTime() + 24 * 60 * 60 * 1000), 9);
  presets.push({label: t.snoozeTomorrow, until: tomorrow});
  const monday = at(now, 9);
  monday.setDate(monday.getDate() + (((8 - monday.getDay()) % 7) || 7));
  presets.push({label: t.snoozeNextWeek, until: monday});
  return presets;
}

const badgeColors = ["bg-sky-500/80", "bg-emerald-500/80", "bg-amber-500/80", "bg-violet-500/80", "bg-rose-500/80", "bg-teal-500/80", "bg-orange-500/80", "bg-indigo-500/80"];
/** Two letters and a stable color per project, where T3 Code shows a favicon. */
export function ProjectBadge({name, className}: {name: string; className?: string}) {
  const words = name.trim().split(/\s+/).filter(Boolean);
  const letters = (words.length > 1 ? `${words[0]![0]}${words[1]![0]}` : name.slice(0, 2)).toUpperCase();
  let hash = 0;
  for (const character of name) hash = (hash * 31 + character.charCodeAt(0)) >>> 0;
  return <span aria-hidden="true" className={cn("inline-grid size-4 shrink-0 place-items-center rounded-[4px] text-[7.5px] font-semibold leading-none text-white", badgeColors[hash % badgeColors.length], className)}>{letters}</span>;
}
function ProviderMark({thread}: {thread: StudioThread}) {
  if (!thread.provider) return null;
  const Icon = thread.provider === "claude" ? ClaudeIcon : OpenAIIcon;
  return <span className="inline-flex shrink-0 items-center text-muted-foreground" title={thread.model ?? undefined}><Icon className="size-3.5" /></span>;
}

export type ThreadActionHandler = (thread: StudioThread, action: {kind: "rename"; title: string} | {kind: "settle"} | {kind: "unsettle"} | {kind: "snooze"; until: string} | {kind: "unsnooze"} | {kind: "unread"} | {kind: "archive"} | {kind: "unarchive"} | {kind: "newThread"}) => void;

/** Live threads as cards, then Snoozed, Settled and Archived shelves, across every project. */
export const ThreadList = memo(function ThreadList({searching, threads, archived, selectedId, select, act, now, t}: {searching: boolean; threads: StudioThread[]; archived: StudioThread[]; selectedId?: string; select: (thread: StudioThread) => void; act: ThreadActionHandler; now: number; t: Copy}) {
  const [snoozedExpanded, setSnoozedOpen] = useState(false);
  const [archivedExpanded, setArchivedOpen] = useState(false);
  const [settledExpanded, setSettledOpen] = useState(true);
  const [settledLimit, setSettledLimit] = useState(10);
  // A search reveals matches without changing the shelves the user left open.
  const snoozedOpen = searching || snoozedExpanded;
  const settledOpen = searching || settledExpanded;
  const archivedOpen = searching || archivedExpanded;
  const {active, snoozed, settled} = useMemo(() => {
    const snoozedList: StudioThread[] = [];
    const settledList: StudioThread[] = [];
    const activeList: StudioThread[] = [];
    for (const thread of threads) {
      if (threadSnoozed(thread, now)) snoozedList.push(thread);
      else if (threadSettled(thread, now)) settledList.push(thread);
      else activeList.push(thread);
    }
    snoozedList.sort((a, b) => time(a.snoozedUntil) - time(b.snoozedUntil));
    settledList.sort((a, b) => (time(b.settledAt) || lastActivity(b)) - (time(a.settledAt) || lastActivity(a)));
    activeList.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id));
    return {active: activeList, snoozed: snoozedList, settled: settledList};
  }, [threads, now]);
  const sortedArchived = useMemo(
    () => archivedOpen ? [...archived].sort((a, b) => time(b.archivedAt) - time(a.archivedAt)) : [],
    [archived, archivedOpen],
  );
  // Idle rows only need minute-scale relative times, so polling doesn't re-render every idle card.
  const idleNow = Math.floor(now / 30_000) * 30_000;
  // A collapsed shelf still shows the thread you are on.
  const shelf = (items: StudioThread[], open: boolean) => open ? items : items.filter(thread => thread.id === selectedId);
  const visibleSettled = searching ? settled : settled.filter((thread, index) => (settledOpen && index < settledLimit) || thread.id === selectedId);
  // The selected conversation may already be visible in the next page.
  const nextSettledCount = !searching && settledOpen && settled.length > visibleSettled.length
    ? settled.slice(settledLimit, settledLimit + 25).filter(thread => thread.id !== selectedId).length
    : 0;
  return <div className="flex flex-col">
    <ul className="flex flex-col gap-px">{active.map(thread => <ThreadCard key={thread.id} thread={thread} selected={thread.id === selectedId} select={select} act={act} now={thread.status === "working" ? now : idleNow} t={t} />)}</ul>
    {!!snoozed.length && <>
      <ShelfHeader searching={searching} label={snoozedOpen ? t.snoozed : `${t.snoozed} (${snoozed.length})`} open={snoozedOpen} toggle={() => setSnoozedOpen(value => !value)} tone="blue" />
      <ul className="flex flex-col gap-px">{shelf(snoozed, snoozedOpen).map(thread => <SlimRow key={thread.id} thread={thread} selected={thread.id === selectedId} select={select} act={act} now={idleNow} t={t} kind="snoozed" />)}</ul>
    </>}
    {!!settled.length && <>
      <ShelfHeader searching={searching} label={settledOpen ? t.settled : `${t.settled} (${settled.length})`} open={settledOpen} toggle={() => setSettledOpen(value => !value)} tone="muted" />
      <ul className="flex flex-col gap-px">{visibleSettled.map(thread => <SlimRow key={thread.id} thread={thread} selected={thread.id === selectedId} select={select} act={act} now={idleNow} t={t} kind="settled" />)}</ul>
      {nextSettledCount > 0 && <button type="button" className="mt-1 px-2.5 text-left text-xs max-md:min-h-11 any-pointer-coarse:min-h-11 text-muted-foreground hover:text-foreground" onClick={() => setSettledLimit(limit => limit + 25)}>{t.showMore.replace("{count}", String(nextSettledCount))}</button>}
    </>}
    {!!archived.length && <>
      <ShelfHeader searching={searching} label={archivedOpen ? t.archivedThreads : `${t.archivedThreads} (${archived.length})`} open={archivedOpen} toggle={() => setArchivedOpen(value => !value)} tone="muted" />
      {archivedOpen && <ul className="flex flex-col gap-px">{sortedArchived.map(thread => <ArchivedRow key={thread.id} thread={thread} act={act} now={idleNow} t={t} />)}</ul>}
    </>}
  </div>;
});

function ShelfHeader({searching, label, open, toggle, tone}: {searching: boolean; label: string; open: boolean; toggle: () => void; tone: "blue" | "muted"}) {
  const className = "mt-2 flex min-h-7 w-full items-center gap-2 rounded-md px-2.5 text-left text-xs font-medium text-muted-foreground max-md:min-h-11 any-pointer-coarse:min-h-11";
  const heading = <>
    <span className={tone === "blue" ? "text-blue-700 dark:text-blue-400" : undefined}>{label}</span>
    <span className="h-px flex-1 bg-border" />
  </>;
  if (searching) return <h3 className={className}>{heading}</h3>;
  return <button type="button" aria-expanded={open} onClick={toggle} className={cn(className, "hover:bg-foreground/5 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring")}>
    {heading}
    <ChevronDownIcon className={cn("size-3", open && "rotate-180")} />
  </button>;
}

function ThreadMenu({thread, act, rename, t, children}: {thread: StudioThread; act: ThreadActionHandler; rename: () => void; t: Copy; children: ReactNode}) {
  const [open, setOpen] = useState(false);
  const settled = thread.settledOverride === "settled";
  const snoozed = open && time(thread.snoozedUntil) > Date.now();
  return <ContextMenu open={open} onOpenChange={setOpen}>
    <ContextMenuTrigger render={<div />}>{children}</ContextMenuTrigger>
    <ContextMenuContent className="w-56">
      {open && <>
        <ContextMenuItem onClick={() => act(thread, {kind: "newThread"})}>{t.newThreadOnBranch.replace("{branch}", thread.branch)}</ContextMenuItem>
        <ContextMenuSeparator />
        {settled ? <ContextMenuItem onClick={() => act(thread, {kind: "unsettle"})}>{t.unsettleThread}</ContextMenuItem> : <ContextMenuItem onClick={() => act(thread, {kind: "settle"})}>{t.settleThread}</ContextMenuItem>}
        {snoozed ? <ContextMenuItem onClick={() => act(thread, {kind: "unsnooze"})}>{t.wakeThread}</ContextMenuItem>
          : <ContextMenuSub><ContextMenuSubTrigger disabled={thread.status === "waiting"}>{t.snooze}</ContextMenuSubTrigger><ContextMenuSubContent>{snoozePresets(t).map(preset => <ContextMenuItem key={preset.label} onClick={() => act(thread, {kind: "snooze", until: preset.until.toISOString()})}>{preset.label}</ContextMenuItem>)}</ContextMenuSubContent></ContextMenuSub>}
        <ContextMenuItem onClick={rename}>{t.renameThread}</ContextMenuItem>
        <ContextMenuItem onClick={() => act(thread, {kind: "unread"})}>{t.markUnread}</ContextMenuItem>
        <ContextMenuSeparator />
        <ContextMenuItem variant="destructive" disabled={thread.status === "working" || thread.status === "waiting"} onClick={() => act(thread, {kind: "archive"})}>{t.archiveThread}</ContextMenuItem>
      </>}
    </ContextMenuContent>
  </ContextMenu>;
}

function SnoozeButton({thread, act, t}: {thread: StudioThread; act: ThreadActionHandler; t: Copy}) {
  const format = useStudioFormat();
  const [open, setOpen] = useState(false);
  return <Popover open={open} onOpenChange={setOpen}>
    <PopoverTrigger render={<button type="button" aria-label={t.snooze} title={t.snooze} className="thread-action aria-expanded:bg-foreground/10" />}><AlarmClockIcon className="size-3.5" /></PopoverTrigger>
    <PopoverContent align="end" className="w-56 gap-0 p-1">
      {open && snoozePresets(t).map(preset => <button type="button" key={preset.label} className="flex w-full items-center justify-between rounded-sm px-2 py-1.5 text-left text-ui hover:bg-accent focus-visible:bg-accent max-md:min-h-11 any-pointer-coarse:min-h-11" onClick={() => {setOpen(false); act(thread, {kind: "snooze", until: preset.until.toISOString()});}}><span>{preset.label}</span><span className="text-xs text-muted-foreground">{format.date(preset.until, {weekday: "short", hour: "numeric"})}</span></button>)}
    </PopoverContent>
  </Popover>;
}

/** The title opens the whole row. Its sibling actions keep native keyboard activation. */
function ConversationTitle({thread, selected, select, act, editing, rename, done, t}: {
  thread: StudioThread; selected: boolean; select: (thread: StudioThread) => void; act: ThreadActionHandler;
  editing: boolean; rename: () => void; done: () => void; t: Copy;
}) {
  const title = threadTitle(thread.title, t);
  const restoreFocus = useRef(false);
  if (!editing) return <button type="button" className="thread-title" aria-current={selected ? "page" : undefined}
    aria-label={`${title}, ${thread.projectName}`} title={`${title} · ${thread.clientName} · ${thread.projectName}`}
    ref={node => {
      if (node && restoreFocus.current) {
        restoreFocus.current = false;
        node.focus();
      }
    }}
    onClick={() => select(thread)} onDoubleClick={rename}>
    <span dir="auto">{title}</span>
  </button>;

  // Blur is the only save path. Escape restores the original value before blurring.
  return <input ref={focusTitle} defaultValue={title} dir="auto" aria-label={t.renameThread} maxLength={120}
    aria-current={selected ? "page" : undefined} className="thread-title relative min-w-0 rounded-sm bg-background px-1 text-sm outline-none ring-2 ring-ring"
    onKeyDown={event => {
      if (event.nativeEvent.isComposing || event.keyCode === 229) return;
      if (event.key !== "Enter" && event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      restoreFocus.current = true;
      if (event.key === "Escape") event.currentTarget.value = title;
      event.currentTarget.blur();
    }}
    onBlur={event => {
      const next = event.currentTarget.value.trim();
      if (next && next !== title) act(thread, {kind: "rename", title: next});
      done();
    }} />;
}

function focusTitle(input: HTMLInputElement | null) {
  input?.focus();
  input?.select();
}

const ThreadCard = memo(function ThreadCard({thread, selected, select, act, now, t}: {thread: StudioThread; selected: boolean; select: (thread: StudioThread) => void; act: ThreadActionHandler; now: number; t: Copy}) {
  const format = useStudioFormat();
  const [editing, setEditing] = useState(false);
  const startEditing = useCallback(() => setEditing(true), []);
  const unread = !selected && threadUnread(thread);
  const woke = !selected && threadWoke(thread);
  const status = thread.status === "waiting" ? <span className="inline-flex items-center gap-1 font-medium text-amber-800 dark:text-amber-300">{t.statusWaiting}</span>
    : thread.status === "working" ? <span className="inline-flex items-center gap-1 font-medium text-sky-700 dark:text-sky-400"><CircleDashedIcon className="size-3.5" />{t.statusWorking} <span className="font-mono tabular-nums">{duration(thread.workingSince, now, format)}</span></span>
    : thread.status === "failed" ? <span className="inline-flex items-center gap-1 font-medium text-red-700 dark:text-red-300">{t.statusFailed}</span>
    : woke ? <span className="inline-flex items-center gap-1 font-medium text-amber-800 dark:text-amber-300"><AlarmClockIcon className="size-3.5" />{t.statusWoke}</span>
    : unread ? <span className="inline-flex items-center gap-1 font-medium text-emerald-700 dark:text-emerald-300"><CircleCheckIcon className="size-3.5" />{t.statusDone}</span>
    : null;
  return <li className="list-none py-0.5" data-studio-thread={thread.id}>
    <ThreadMenu thread={thread} act={act} rename={startEditing} t={t}>
      <div className="thread-row thread-card">
        <span className="col-start-1 row-start-1 flex min-w-0 items-center gap-1.5" title={`${thread.clientName} · ${thread.projectName}`}>
          <ProjectBadge name={thread.projectName} className="thread-badge" />
          <span className="truncate">{thread.projectName}</span>
        </span>
        <ConversationTitle thread={thread} selected={selected} select={select} act={act} editing={editing} rename={startEditing} done={() => setEditing(false)} t={t} />
        <span className="thread-branch flex min-w-0 items-center gap-1.5">
          <span className="min-w-0 flex-1 truncate">{thread.branch === "main" ? t.mainDesign : thread.branch}{thread.primary && thread.branch !== "main" && ` · ${t.primaryBranch}`}</span>
          <ProviderMark thread={thread} />
        </span>
        <span className="thread-time">{status ?? relativeTime(lastActivity(thread), now, format)}</span>
        {!editing && thread.status !== "waiting" && <span className="thread-actions">
          <SnoozeButton thread={thread} act={act} t={t} />
          <button type="button" className="thread-action" title={t.settle} disabled={thread.status === "working"} onClick={() => act(thread, {kind: "settle"})}>
            <CheckIcon className="size-3.5" /><span className="max-[390px]:sr-only">{t.settle}</span>
          </button>
        </span>}
      </div>
    </ThreadMenu>
  </li>;
});

const SlimRow = memo(function SlimRow({thread, selected, select, act, now, t, kind}: {thread: StudioThread; selected: boolean; select: (thread: StudioThread) => void; act: ThreadActionHandler; now: number; t: Copy; kind: "snoozed" | "settled"}) {
  const format = useStudioFormat();
  const [editing, setEditing] = useState(false);
  const startEditing = useCallback(() => setEditing(true), []);
  const action = kind === "snoozed" ? t.wakeThread : t.unsettleThread;
  return <li className="list-none" data-studio-thread={thread.id}>
    <ThreadMenu thread={thread} act={act} rename={startEditing} t={t}>
      <div className="thread-row thread-slim">
        <ProjectBadge name={thread.projectName} className="thread-badge" />
        <ConversationTitle thread={thread} selected={selected} select={select} act={act} editing={editing} rename={startEditing} done={() => setEditing(false)} t={t} />
        <span className={cn("thread-time", kind === "snoozed" && "text-blue-700 dark:text-blue-400")}>
          {relativeTime(kind === "snoozed" ? time(thread.snoozedUntil) : time(thread.settledAt) || lastActivity(thread), now, format)}
        </span>
        {!editing && <button type="button" aria-label={action} title={action} className="thread-actions thread-action"
          onClick={() => act(thread, {kind: kind === "snoozed" ? "unsnooze" : "unsettle"})}>
          {kind === "snoozed" ? <AlarmClockOffIcon className="size-3.5" /> : <Undo2Icon className="size-3.5" />}
        </button>}
      </div>
    </ThreadMenu>
  </li>;
});

/** An archived conversation can only be restored; it opens again from the live list. */
const ArchivedRow = memo(function ArchivedRow({thread, act, now, t}: {thread: StudioThread; act: ThreadActionHandler; now: number; t: Copy}) {
  const format = useStudioFormat();
  const title = threadTitle(thread.title, t);
  return <li className="thread-row thread-slim" data-studio-thread={thread.id}>
    <ProjectBadge name={thread.projectName} className="thread-badge" />
    <span className="thread-title" title={`${thread.projectName} · ${title}`}>{title}</span>
    <span className="thread-time">{relativeTime(time(thread.archivedAt), now, format)}</span>
    <button type="button" aria-label={`${t.unarchive}: ${title}`} title={t.unarchive} onClick={() => act(thread, {kind: "unarchive"})} className="thread-actions thread-action">
      <ArchiveRestoreIcon className="size-3.5" /><span className="max-md:sr-only any-pointer-coarse:sr-only">{t.unarchive}</span>
    </button>
  </li>;
});
