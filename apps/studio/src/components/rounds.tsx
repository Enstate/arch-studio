import { StudioFailure } from "./studio-failure";
import { conversationVersions } from "../lib/conversation";
import type { AgentProvider, AgentProviderStatus } from "@arch/agent";
import { Button } from "@arch/ui/components/button";
import { Spinner } from "@arch/ui/components/spinner";
import { cn } from "@arch/ui/lib/utils";
import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { BotIcon, BoxIcon, CheckIcon, ClockIcon, MessageCircleQuestionIcon, PlayIcon, ChevronDownIcon, CircleAlertIcon, EyeIcon, FileTextIcon, GitBranchIcon, GlobeIcon, HammerIcon, ImageIcon, MessageCircleIcon, PaperclipIcon, ScanSearchIcon, SquarePenIcon, TerminalIcon, WrenchIcon, XIcon } from "lucide-react";
import { type DragEvent, type KeyboardEvent, type MouseEvent, type ReactNode, memo, useCallback, useMemo, useRef, useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkBreaks from "remark-breaks";
import remarkGfm from "remark-gfm";
import { Dialog, DialogContent, DialogTitle } from "@arch/ui/components/dialog";
import { Input } from "@arch/ui/components/input";
import { answerApproval, answerQuestion, cancelQueuedRequest, queueRequest, queuedRequests, sendQueuedRequest, steerRound, threadActivities, threadAgent, discardChanges, interruptRound, resumeRound, roundActivity, roundImage, roundTimeline, startRound } from "../lib/server";
import type { RoundActivity, RoundEvent, RoundSummary, StudioBranch, StudioVersion } from "../lib/model";
import type { studioText } from "../lib/messages";
import { useStudioFormat } from "../lib/locale";
import { failureCode } from "../lib/diagnostics";
import { agentProvidersQuery, agentRunnable, openSettings, useDisabledAgents } from "../lib/settings";
import { type DraftAttachment, clearComposerDraft, saveComposerDraft, useComposerDraft } from "../lib/composer-draft";
import { requestThreadNotifications } from "../lib/thread-notifications";
import { type ModelChoice, type ModelSettings, ModelPicker, settingValue, TraitsPicker } from "./model-picker";
import { pollBackoff } from "./query-helpers";

// The timeline and composer follow T3 Code's MessagesTimeline and ChatComposer
// (apps/web/src/components/chat, MIT): user bubbles, unboxed agent text and compact tool rows.

type Copy = typeof studioText.en;
type Entry = { kind: "round"; round: RoundSummary; at: string } | { kind: "version"; version: StudioVersion; at: string };
type ApprovalEvent = Extract<RoundEvent, { type: "approval" }>;
type QuestionEvent = Extract<RoundEvent, { type: "question" }>;
type LimitEvent = Extract<RoundEvent, { type: "limit" }>;
type WorkEvent = Extract<RoundEvent, { type: "tool" | "approval-resolved" | "build" | "retry" | "approval" | "image" | "question" | "question-answered" }>;
type ImageEvent = Extract<RoundEvent, { type: "image" }>;
type Segment = { kind: "work"; events: WorkEvent[] } | { kind: "text"; itemId: string; text: string } | { kind: "steer"; text: string };

/** Versions reachable from a branch head, newest first. A branch shares its fork point's history. */
export function branchVersions(versions: StudioVersion[], headId: string | null) {
  const byId = new Map(versions.map(version => [version.id, version]));
  const lineage: StudioVersion[] = [];
  for (let current = headId ? byId.get(headId) : undefined; current; current = current.parentId ? byId.get(current.parentId) : undefined) lineage.push(current);
  return lineage;
}

const remarkPlugins = [remarkGfm, remarkBreaks];
const emptyProviders: AgentProviderStatus[] = [];
const emptyRoundEvents: RoundEvent[] = [];

/**
 * What a saved version records. Only a version with a built model counts as a design version;
 * the others are the project folder saved when it was created, when files arrived or before a build.
 */
export type VersionChange = {kind: "model"} | {kind: "created"; files: number} | {kind: "files"; added: string[]} | {kind: "unbuilt"};
export function versionChange(version: StudioVersion, versions: StudioVersion[], byId?: ReadonlyMap<string, StudioVersion>): VersionChange {
  if (version.hasArtifact) return {kind: "model"};
  if (!version.parentId) return {kind: "created", files: version.references.length};
  const parent = byId ? byId.get(version.parentId) : versions.find(item => item.id === version.parentId);
  const before = new Set(parent?.references.map(reference => reference.path));
  const added = parent ? version.references.filter(reference => !before.has(reference.path)).map(reference => reference.label) : [];
  return added.length ? {kind: "files", added} : {kind: "unbuilt"};
}

/** One cache entry per round. The server rewrites the newest text event while it streams. */
function useRoundActivity(projectId: string, roundId: string | undefined, live: boolean, poll = true, enabled = true) {
  const queryClient = useQueryClient();
  const key = ["studio-round-activity", roundId];
  return useQuery({
    queryKey: key,
    enabled: enabled && !!roundId,
    staleTime: live ? 0 : Infinity,
    retry: false,
    refetchInterval: poll
      ? query => {
          const status = query.state.data?.round.status;
          if (status && status !== "running") return false;
          if (!live && status !== "running") return false;
          if (query.state.status === "error") return pollBackoff(query.state.fetchFailureCount);
          return 1000;
        }
      : false,
    queryFn: async (): Promise<RoundActivity> => {
      const previous = queryClient.getQueryData<RoundActivity>(key);
      const next = await roundActivity({data: {roundId: roundId!, after: previous ? Math.max(0, previous.events.length - 1) : 0}});
      // Refresh only what the finished round changed, leaving immutable previews/images/library cached.
      if (previous?.round.status === "running" && next.round.status !== "running") {
        void Promise.all([
          queryClient.invalidateQueries({queryKey: ["studio-rounds", projectId]}),
          queryClient.invalidateQueries({queryKey: ["studio-project", projectId]}),
          queryClient.invalidateQueries({queryKey: ["studio-threads"]}),
          queryClient.invalidateQueries({queryKey: ["studio-edits", projectId]}),
          queryClient.invalidateQueries({queryKey: ["studio-queued", projectId]}),
          queryClient.invalidateQueries({queryKey: ["studio-thread-agent", projectId]}),
        ]);
      }
      return previous ? {...next, from: 0, events: [...previous.events.slice(0, next.from), ...next.events]} : next;
    },
  });
}

const timelineSnapshots = new Map<string, {revision: string; rounds: RoundSummary[]}>();
const TIMELINE_CACHE_LIMIT = 32;
function cacheTimeline(projectId: string, revision: string, rounds: RoundSummary[]) {
  timelineSnapshots.delete(projectId);
  timelineSnapshots.set(projectId, {revision, rounds});
  while (timelineSnapshots.size > TIMELINE_CACHE_LIMIT) {
    timelineSnapshots.delete(timelineSnapshots.keys().next().value!);
  }
}
/** The project's working surface: what was asked, what the agent did and what each round rendered. */
export const Rounds = memo(function Rounds({projectId, threadId, startedAt, branch, versions, versionLabel, openVersion, compare, forkFrom, ensureGrant, t}: {projectId: string; threadId: string; /** When the conversation began; it continues the branch from there. */ startedAt: string; branch: StudioBranch; versions: StudioVersion[]; versionLabel: (version: StudioVersion) => string; openVersion: (id: string) => void; compare: (base: string, target: string) => void; forkFrom: (checkpointId: string) => void; ensureGrant: (then: () => void) => void; t: Copy}) {
  const timeline = useQuery({
    queryKey: ["studio-rounds", projectId],
    queryFn: async () => {
      const cached = timelineSnapshots.get(projectId);
      const response = await roundTimeline({data: {projectId, ...(cached ? {revision: cached.revision} : {})}});
      if (response.unchanged && cached) return cached.rounds;
      if (response.unchanged) {
        const fresh = await roundTimeline({data: {projectId}});
        if (fresh.unchanged) return cached?.rounds ?? [];
        cacheTimeline(projectId, fresh.revision, fresh.rounds);
        return fresh.rounds;
      }
      cacheTimeline(projectId, response.revision, response.rounds);
      return response.rounds;
    },
    retry: false,
    refetchInterval: query => {
      if (query.state.status === "error") return pollBackoff(query.state.fetchFailureCount);
      return query.state.data?.some(round => round.status === "running") ? 2_000 : 10_000;
    },
  });
  const versionById = useMemo(() => new Map(versions.map(item => [item.id, item])), [versions]);
  const lineage = useMemo(() => branchVersions(versions, branch.headId), [versions, branch.headId]);
  const {rounds, entries, start, hasModel, running, settledKey, settledCount} = useMemo(() => {
    const allRounds = timeline.data ?? [];
    const threadRounds = allRounds.filter(round => round.threadId === threadId);
    const roundCheckpoints = new Set(allRounds.map(round => round.checkpointId));
    const attachedTo = new Set(threadRounds.filter(round => round.attachments.length).map(round => round.parentCheckpointId));
    const conv = conversationVersions(lineage, startedAt);
    const modelPresent = lineage.some(item => item.hasArtifact);
    // Saved versions without a round came from a manual build, the CLI or an import.
    const merged: Entry[] = [
      ...threadRounds.map(round => ({kind: "round" as const, round, at: round.startedAt})),
      // Documents attached to a request are saved just before it. The request already lists them.
      ...conv.since.filter(version => !roundCheckpoints.has(version.id) && !(attachedTo.has(version.id) && versionChange(version, versions, versionById).kind === "files")).map(version => ({kind: "version" as const, version, at: version.createdAt})),
    ].sort((a, b) => a.at.localeCompare(b.at));
    const settled = threadRounds.filter(round => round.status !== "running");
    return {
      rounds: threadRounds,
      entries: merged,
      start: conv.start,
      hasModel: modelPresent,
      running: threadRounds.find(round => round.status === "running"),
      settledKey: settled.map(round => `${round.id}:${round.status}`).join(","),
      settledCount: settled.length,
    };
  }, [timeline.data, threadId, lineage, startedAt, versions, versionById]);
  // One batched SQLite query loads every settled round's activity for the thread instead of N per-round RPCs.
  const activities = useQuery({
    queryKey: ["studio-thread-activities", projectId, threadId, settledKey],
    queryFn: () => threadActivities({data: {projectId, threadId}}),
    enabled: settledCount > 0,
    staleTime: Infinity,
    retry: false,
    placeholderData: keepPreviousData,
  });
  const revise = useCallback((text: string) => {
    saveComposerDraft(projectId, threadId, `${t.reviseRequest}\n\n${text}`);
  }, [projectId, threadId, t.reviseRequest]);
  const changeText = (item: StudioVersion) => {
    const change = versionChange(item, versions, versionById);
    return change.kind === "model" ? `${t.modelBuilt} · ${versionLabel(item)}`
      : change.kind === "created" ? `${t.projectCreated}${change.files ? ` · ${change.files} ${change.files === 1 ? t.fileShort : t.filesShort}` : ""}`
      : change.kind === "files" ? `${t.filesAdded} · ${change.added.join(", ")}`
      : t.unbuiltChanges;
  };
  const lastRoundId = rounds.at(-1)?.id;
  return <div className="flex min-h-0 flex-1 flex-col">
    {/* Reversed flow keeps the newest activity in view while it streams, without scroll effects. */}
    <div className="flex min-h-0 flex-1 flex-col-reverse overflow-y-auto"><div className="mx-auto w-full max-w-3xl px-3 pt-6 pb-4 sm:px-5">
      {start && <FoldRow>{start.id === branch.forkedFrom && <GitBranchIcon className="size-3" />}<span className="min-w-0 flex-1 truncate">{start.hasArtifact ? `${t.forkedFrom} ${versionLabel(start)}` : changeText(start)}</span>{start.hasArtifact && <button type="button" className="hover:text-foreground" onClick={() => openVersion(start.id)}>{t.openModel}</button>}</FoldRow>}
      {entries.map(entry => {
        if (entry.kind === "version") {
          return <FoldRow key={entry.version.id}><span className="min-w-0 flex-1 truncate" title={entry.version.checkpointId.slice(0, 7)}>{changeText(entry.version)}</span>{entry.version.hasArtifact && <button type="button" className="hover:text-foreground" onClick={() => openVersion(entry.version.id)}>{t.openModel}</button>}</FoldRow>;
        }
        const settled = entry.round.status !== "running";
        const hasBatched =
          settled &&
          activities.isSuccess &&
          (!activities.isPlaceholderData || Object.hasOwn(activities.data, entry.round.id));
        const batchedEvents = hasBatched ? (activities.data[entry.round.id] ?? emptyRoundEvents) : undefined;
        const activitiesLoading =
          settled &&
          !hasBatched &&
          (activities.isPending || (activities.isPlaceholderData && activities.isFetching));
        return <RoundTurn key={entry.round.id} projectId={projectId} round={entry.round} batchedEvents={batchedEvents} activitiesLoading={activitiesLoading} resumable={entry.round.id === lastRoundId && !running} ensureGrant={ensureGrant} version={entry.round.checkpointId ? versionById.get(entry.round.checkpointId) : undefined} branch={branch} label={versionLabel} openVersion={openVersion} compare={compare} forkFrom={forkFrom} revise={revise} t={t} />;
      })}
      {!rounds.length && !timeline.isPending && (hasModel
        // A conversation on a built design picks up from it; the first-model suggestions no longer apply.
        ? <div className="grid justify-items-center gap-1 py-16 text-center text-sm"><p className="text-foreground">{t.roundsContinue}</p><p className="max-w-md text-xs text-muted-foreground">{t.roundsContinueHint}</p></div>
        : <div className="grid justify-items-center gap-1 py-16 text-center text-sm">
          <p className="text-foreground">{t.roundsEmpty}</p><p className="max-w-md text-xs text-muted-foreground">{t.roundsEmptyHint}</p>
          <div className="mt-4 flex flex-wrap justify-center gap-2">{starters(t).map(starter => <Button key={starter.title} type="button" size="sm" variant="outline" onClick={() => saveComposerDraft(projectId, threadId, starter.request)}><starter.icon />{starter.title}</Button>)}</div>
        </div>)}
    </div></div>
    <div className="shrink-0 px-3 pb-3 sm:px-5 sm:pb-4">
      <Composer key={threadId} projectId={projectId} threadId={threadId} branch={branch} running={running} canCritique={hasModel} ensureGrant={ensureGrant} t={t} />
    </div>
  </div>;
});

/** Ready-made first requests. They fill the composer so the person can read and adjust them before sending. */
export function starters(t: Copy) {
  return [
    {icon: FileTextIcon, title: t.reviewDocuments, hint: t.reviewDocumentsHint, request: t.reviewDocumentsRequest},
    {icon: BoxIcon, title: t.firstModel, hint: t.firstModelHint, request: t.firstModelRequest},
  ];
}

const FoldRow = memo(function FoldRow({children}: {children: ReactNode}) {
  return <div className="pb-4"><div className="flex items-center gap-1.5 border-b border-border/60 px-1 pb-2 pt-1 text-xs tabular-nums text-muted-foreground">{children}</div></div>;
});

/** Text items stay prose; consecutive tool, approval and build events form one work group. */
function segments(events: RoundEvent[]): Segment[] {
  const result: Segment[] = [];
  // A steer can split a tool's start from its finish. A finished tool shows once, where it finished.
  const finished = new Set(events.flatMap(event => event.type === "tool" && event.status !== "started" ? [event.itemId] : []));
  for (const event of events) {
    if (event.type === "session" || event.type === "completed" || event.type === "limit") continue;
    if (event.type === "tool" && event.status === "started" && finished.has(event.itemId)) continue;
    const last = result.at(-1);
    if (event.type === "steer") result.push({kind: "steer", text: event.text});
    else if (event.type === "text") {
      if (last?.kind === "text" && last.itemId === event.itemId) last.text += event.delta;
      else result.push({kind: "text", itemId: event.itemId, text: event.delta});
    } else if (last?.kind === "work") last.events.push(event);
    else result.push({kind: "work", events: [event]});
  }
  return result;
}

const RoundTurn = memo(function RoundTurn({projectId, round, batchedEvents, activitiesLoading, resumable, ensureGrant, version, branch, label, openVersion, compare, forkFrom, revise, t}: {projectId: string; round: RoundSummary; batchedEvents?: RoundEvent[]; activitiesLoading: boolean; resumable: boolean; ensureGrant: (then: () => void) => void; version?: StudioVersion; branch: StudioBranch; label: (version: StudioVersion) => string; openVersion: (id: string) => void; compare: (base: string, target: string) => void; forkFrom: (checkpointId: string) => void; revise: (text: string) => void; t: Copy}) {
  const format = useStudioFormat();
  const live = round.status === "running";
  const activity = useRoundActivity(projectId, round.id, live, true, live || (batchedEvents === undefined && !activitiesLoading));
  const queryClient = useQueryClient();
  const discard = useMutation({
    mutationFn: () => discardChanges({data: {projectId, name: round.branch}}),
    onSuccess: () => Promise.all([
      queryClient.invalidateQueries({queryKey: ["studio-project", projectId]}),
      queryClient.invalidateQueries({queryKey: ["studio-rounds", projectId]}),
      queryClient.invalidateQueries({queryKey: ["studio-edits", projectId]}),
      queryClient.invalidateQueries({queryKey: ["studio-threads"]}),
    ]),
  });
  const resume = useMutation({mutationFn: () => resumeRound({data: {projectId, roundId: round.id}}), onSuccess: () => queryClient.invalidateQueries({queryKey: ["studio-rounds", projectId]})});
  const canResume = resumable && round.kind === "request" && round.provider !== null && (round.status === "interrupted" || round.status === "failed");
  const events = live ? (activity.data?.events ?? emptyRoundEvents) : (batchedEvents ?? activity.data?.events ?? emptyRoundEvents);
  const parts = useMemo(() => segments(events), [events]);
  const lastText = parts.findLastIndex(part => part.kind === "text");
  const stills = useMemo(() => version?.outputs.filter(output => output.kind === "still").slice(0, 4) ?? [], [version]);
  // A plan limit explains the failure better than the provider's error text.
  const limit = useMemo(
    () => (round.status === "failed" || round.status === "interrupted") ? events.findLast((event): event is LimitEvent => event.type === "limit") : undefined,
    [round.status, events],
  );
  const errorEvents = useMemo<WorkEvent[] | null>(
    () => round.error ? [{type: "build", status: "failed", error: round.error, checkpointId: null}] : null,
    [round.error],
  );
  return <div data-studio-round={round.status} className="[content-visibility:auto] [contain-intrinsic-size:auto_180px]">
    <UserRow round={round} t={t} />
    {parts.map((part, index) => part.kind === "steer"
      ? <div key={`steer:${index}`} data-studio-steer className="flex flex-col items-end gap-1 pb-3">
          <div className="max-w-[80%] rounded-2xl bg-accent/70 px-3 py-2"><p className="whitespace-pre-wrap wrap-break-word text-sm leading-relaxed text-foreground">{part.text}</p></div>
          <span className="pe-1 text-[11px] text-muted-foreground">{t.steered}</span>
        </div>
      : part.kind === "text"
      ? <div key={`text:${part.itemId}`} className={index === lastText && !live ? "pb-4" : "pb-2"}>
          <div className="relative min-w-0 px-1 py-0.5"><ChatMarkdown text={part.text} /></div>
        </div>
      : <div key={`work:${index}`} className="pb-2"><WorkGroup roundId={round.id} events={part.events} live={live} cwd={branch.directory} t={t} /></div>)}
    {live && <WorkingRow startedAt={round.startedAt} t={t} />}
    {limit ? <LimitNotice limit={limit} provider={round.provider} t={t} /> : errorEvents && <div className="pb-2"><WorkGroup roundId={round.id} events={errorEvents} live={false} cwd={branch.directory} heading={t.roundFailed} t={t} /></div>}
    {!live && <div className="group/assistant pb-6">
      {!!stills.length && <div className="mb-2 grid max-w-[560px] grid-cols-2 gap-2 px-1">{stills.map(still => <button type="button" key={still.id} onClick={() => openVersion(version!.id)} className="overflow-hidden rounded-lg border border-border/80 bg-background/70"><img src={still.url} alt={still.label} loading="lazy" decoding="async" className="block aspect-video w-full object-cover" /></button>)}</div>}
      <div className="flex flex-wrap items-center gap-0.5 px-1 text-xs tabular-nums text-muted-foreground">
        {round.status === "interrupted" && <span className="pe-2">{version ? t.stoppedSaved : t.roundInterrupted}</span>}
        {canResume && <Button size="xs" variant="outline" className="me-1" disabled={resume.isPending} onClick={() => ensureGrant(() => resume.mutate())}><PlayIcon />{t.continueRound}</Button>}
        {version && <span className="pe-1.5">{label(version)}</span>}
        {version?.hasArtifact && <Button size="xs" variant="ghost" onClick={() => openVersion(version.id)}>{t.openModel}</Button>}
        {version?.parentId && round.kind !== "critique" && <Button size="xs" variant="ghost" onClick={() => compare(version.parentId!, version.id)}>{t.compareWithPrevious}</Button>}
        {version && version.id !== branch.headId && <Button size="xs" variant="ghost" onClick={() => forkFrom(version.id)}><GitBranchIcon />{t.continueHere}</Button>}
        {round.kind === "critique" && round.summary && <Button size="xs" variant="ghost" onClick={() => revise(round.summary!)}>{t.reviseFromCritique}</Button>}
        {round.status === "failed" && round.kind === "request" && <Button size="xs" variant="ghost" disabled={discard.isPending} onClick={() => discard.mutate()} title={t.discardHint}>{t.discardChanges}</Button>}
        <span className="ms-auto opacity-0 transition-opacity duration-200 group-hover/assistant:opacity-100">{round.model}{round.completedAt && ` · ${format.date(round.completedAt, {hour: "2-digit", minute: "2-digit"})}`}</span>
      </div>
      {(discard.error ?? resume.error) && <StudioFailure className="px-1 pt-1 text-xs text-destructive" error={(discard.error ?? resume.error)!} />}
    </div>}
  </div>;
});

const planNames: Record<AgentProvider, string> = {claude: "Claude", codex: "ChatGPT"};
function LimitNotice({limit, provider, t}: {limit: LimitEvent; provider: AgentProvider | null; t: Copy}) {
  const format = useStudioFormat();
  const text = (limit.resetsAt ? t.limitReached.replace("{time}", format.date(limit.resetsAt, {weekday: "short", hour: "numeric", minute: "2-digit"})) : t.limitReachedSoon)
    .replace("{provider}", provider ? planNames[provider] : "").replace("{continue}", t.continueRound);
  return <div className="pb-2"><p role="status" data-studio-limit className="flex items-start gap-2 rounded-lg border border-amber-500/30 bg-amber-500/8 px-3 py-2 text-xs leading-relaxed text-amber-800 dark:text-amber-200"><ClockIcon className="mt-0.5 size-3.5 shrink-0" />{text}</p></div>;
}

const UserRow = memo(function UserRow({round, t}: {round: RoundSummary; t: Copy}) {
  const format = useStudioFormat();
  return <div className="group flex flex-col items-end gap-1 pb-4">
    <div className="relative max-w-[80%] rounded-2xl bg-accent p-3">
      {!!round.attachments.length && <div className="mb-2 flex flex-wrap gap-1.5">{round.attachments.map(item => <span key={item.sha256} className="inline-flex items-center gap-1 rounded-md border border-border/80 bg-background/70 px-1.5 py-0.5 text-[11px] text-muted-foreground">{item.mimeType.startsWith("image/") ? <ImageIcon className="size-3" /> : <FileTextIcon className="size-3" />}{item.name}</span>)}</div>}
      {round.kind === "critique" && <p className="mb-1 flex items-center gap-1 text-[11px] font-medium text-muted-foreground"><ScanSearchIcon className="size-3" />{t.critique}</p>}
      <p className="whitespace-pre-wrap wrap-break-word text-sm leading-relaxed text-foreground">{round.request}</p>
    </div>
    <div className="flex w-full max-w-[80%] items-center justify-end pe-1 text-xs tabular-nums text-muted-foreground opacity-0 transition-opacity duration-200 group-hover:opacity-100">{format.date(round.startedAt, {dateStyle: "short", timeStyle: "short"})}</div>
  </div>;
});

const ChatMarkdown = memo(function ChatMarkdown({text}: {text: string}) {
  return <div className="chat-markdown w-full min-w-0 text-sm leading-relaxed text-foreground/80"><ReactMarkdown remarkPlugins={remarkPlugins}>{text}</ReactMarkdown></div>;
});

/** "Working for 12s". The activity query repaints every second while the round runs. */
function WorkingRow({startedAt, t}: {startedAt: string; t: Copy}) {
  const format = useStudioFormat();
  const seconds = Math.max(0, Math.floor((Date.now() - Date.parse(startedAt)) / 1000));
  const elapsed = seconds < 60 ? format.duration(seconds, "second") : `${format.duration(Math.floor(seconds / 60), "minute")} ${format.duration(seconds % 60, "second")}`;
  return <div className="py-0.5 pb-4 pl-1.5">
    <div className="flex items-center gap-2 pt-1 text-[11px] tabular-nums text-muted-foreground/70">
      <span className="inline-flex items-center gap-[3px]">
        <span className="h-1 w-1 animate-status-pulse rounded-full bg-muted-foreground/30" />
        <span className="h-1 w-1 animate-status-pulse rounded-full bg-muted-foreground/30 [animation-delay:200ms]" />
        <span className="h-1 w-1 animate-status-pulse rounded-full bg-muted-foreground/30 [animation-delay:400ms]" />
      </span>
      <span>{t.workingFor} {elapsed}</span>
    </div>
  </div>;
}

type WorkEntry = {id: string; icon: typeof TerminalIcon; heading: string; preview: string | null; body: string | null; state: "running" | "done" | "failed" | "none"; error?: boolean};

/** Tool details arrive as "Tool: input". Show the part a person reads: a command, a path or a query. */
function toolPreview(detail: string | null, cwd: string) {
  if (!detail) return {name: "", preview: null, body: null};
  const separator = detail.indexOf(": ");
  const name = separator > 0 ? detail.slice(0, separator) : "";
  const rest = separator > 0 ? detail.slice(separator + 2) : detail;
  if (rest === "{}") return {name, preview: null, body: null};
  let preview = rest;
  try {
    const input = JSON.parse(rest) as Record<string, unknown>;
    const value = [input.command, input.file_path, input.path, input.pattern, input.url, input.query, input.notebook_path].find(item => typeof item === "string");
    preview = typeof value === "string" ? value : rest;
  } catch {
    // Long inputs arrive truncated and no longer parse. Read the leading field directly.
    const field = /"(command|file_path|path|pattern|url|query|notebook_path)"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(rest);
    if (field) preview = field[2]!.replace(/\\"/g, '"').replace(/\\\\/g, "\\");
  }
  const local = (value: string) => value.split(`${cwd}/`).join("").split(cwd).join(".");
  const shown = local(preview);
  return {name, preview: shown.split("\n")[0]!.slice(0, 300), body: rest.length > shown.length + 40 || rest.includes("\n") ? local(rest) : null};
}

function toolIcon(name: string, title: string) {
  const value = `${name} ${title}`.toLowerCase();
  if (/bash|command|shell|exec/.test(value)) return TerminalIcon;
  if (/write|edit|file change|patch/.test(value)) return SquarePenIcon;
  if (/read|glob|grep|\bls\b|view/.test(value)) return EyeIcon;
  if (/web|fetch|search/.test(value)) return GlobeIcon;
  if (/agent|task/.test(value)) return BotIcon;
  return WrenchIcon;
}

function workEntries(events: WorkEvent[], live: boolean, cwd: string, t: Copy): WorkEntry[] {
  // Index requests once so approval/question resolution stays O(1) per event.
  const approvalsById = new Map<string, ApprovalEvent>();
  const questionsById = new Map<string, QuestionEvent>();
  for (const event of events) {
    if (event.type === "approval" && !approvalsById.has(event.requestId)) approvalsById.set(event.requestId, event);
    else if (event.type === "question" && !questionsById.has(event.requestId)) questionsById.set(event.requestId, event);
  }
  // Tool items report start and finish separately. Keep each item once, at its latest state.
  const entries = new Map<string, WorkEntry>();
  // A build reports start and outcome. Show one row that settles, as tool rows do.
  let build = 0;
  for (const [index, event] of events.entries()) {
    if (event.type === "tool") {
      const {name, preview, body} = toolPreview(event.detail, cwd);
      // The question and its answer get their own row below.
      if (name === "AskUserQuestion") continue;
      const previous = entries.get(event.itemId);
      entries.set(event.itemId, {id: event.itemId, icon: toolIcon(name, event.title), heading: name || event.title, preview: preview ?? previous?.preview ?? null, body: body ?? previous?.body ?? null, state: event.status === "started" ? live ? "running" : "none" : event.status === "failed" ? "failed" : "done"});
    } else if (event.type === "approval-resolved") {
      // Pending approvals live in the composer. The timeline records the decision.
      const request = approvalsById.get(event.requestId);
      const {preview, body} = toolPreview(request?.detail ?? null, cwd);
      entries.set(`approval:${event.requestId}`, {id: `approval:${event.requestId}`, icon: TerminalIcon, heading: event.decision === "accept" ? t.approved : t.declined, preview, body, state: event.decision === "accept" ? "done" : "failed"});
    } else if (event.type === "question-answered") {
      // Open questions live in the composer. The timeline records what was asked and the answer.
      const asked = questionsById.get(event.requestId)?.questions ?? [];
      const answers = Object.values(event.answers).filter(Boolean);
      entries.set(`question:${event.requestId}`, {id: `question:${event.requestId}`, icon: MessageCircleQuestionIcon, heading: answers.length ? t.answered : t.questionClosed, preview: answers.join(" · ") || asked[0]?.question || null, body: asked.length ? asked.map(question => `${question.question}\n→ ${event.answers[question.id] || "—"}`).join("\n\n") : null, state: answers.length ? "done" : "none"});
    } else if (event.type === "build") {
      if (event.status === "started") build = index;
      entries.set(`build:${build}`, {id: `build:${build}`, icon: event.status === "failed" ? CircleAlertIcon : HammerIcon, heading: event.status === "started" ? t.buildStarted : event.status === "completed" ? t.buildCompleted : event.status === "skipped" ? t.buildSkipped : t.buildFailed, preview: event.error?.split("\n")[0] ?? null, body: event.error?.includes("\n") ? event.error : null, state: event.status === "started" ? live ? "running" : "none" : event.status === "failed" ? "failed" : "done", error: event.status === "failed"});
    } else if (event.type === "retry") {
      entries.set(`retry:${index}`, {id: `retry:${index}`, icon: MessageCircleIcon, heading: event.reason === "storeys" ? t.storeyWarnings : t.retrying, preview: null, body: event.prompt, state: "none"});
    }
  }
  return [...entries.values()];
}

const visibleWork = 6;
const WorkGroup = memo(function WorkGroup({roundId, events, live, cwd, heading, t}: {roundId: string; events: WorkEvent[]; live: boolean; cwd: string; heading?: string; t: Copy}) {
  const [expanded, setExpanded] = useState(false);
  const entries = useMemo(() => {
    const list = workEntries(events, live, cwd, t);
    return heading ? list.map(entry => ({...entry, heading})) : list;
  }, [events, live, cwd, heading, t]);
  const images = useMemo(() => events.filter((event): event is ImageEvent => event.type === "image"), [events]);
  if (!entries.length && !images.length) return null;
  const hidden = expanded ? 0 : Math.max(0, entries.length - visibleWork);
  return <section className="-mx-1 space-y-0.5 px-1 py-0.5">
    {entries.length > visibleWork && <button type="button" className="flex w-full cursor-pointer items-center gap-1.5 rounded-md px-0.5 py-0.5 text-left text-[12px] leading-5 transition-colors duration-150 hover:bg-accent/20" aria-expanded={expanded} onClick={() => setExpanded(value => !value)}>
      <span className="flex size-5 shrink-0 items-center justify-center text-muted-foreground/65"><ChevronDownIcon className={cn("size-3.5 shrink-0 opacity-70 transition-transform duration-200", expanded && "rotate-180")} /></span>
      <span className="font-medium text-foreground/82">{expanded ? t.showFewerTools : `+${hidden} ${t.previousTools}`}</span>
    </button>}
    <div className="space-y-px">{entries.slice(hidden).map(entry => <WorkRow key={entry.id} entry={entry} t={t} />)}</div>
    {!!images.length && <div className="flex flex-wrap gap-2 px-0.5 pt-1.5 pb-0.5">{images.map(image => <ViewedImage key={`${image.itemId}:${image.sha256}`} roundId={roundId} image={image} />)}</div>}
  </section>;
});

/** What the agent looked at, as it was when it looked. */
const ViewedImage = memo(function ViewedImage({roundId, image}: {roundId: string; image: ImageEvent}) {
  const [open, setOpen] = useState(false);
  const source = useQuery({queryKey: ["studio-round-image", roundId, image.sha256], queryFn: () => roundImage({data: {roundId, sha256: image.sha256}}), staleTime: Infinity, gcTime: 30 * 60_000});
  return <>
    <button type="button" title={image.name} onClick={() => setOpen(true)} disabled={!source.data} className="h-24 overflow-hidden rounded-lg border border-border/80 bg-background/70 transition-colors hover:border-border">
      {source.data ? <img src={source.data} alt={image.name} loading="lazy" decoding="async" className="block h-full w-auto max-w-56 object-contain" /> : <span className="grid h-full w-32 place-items-center"><Spinner className="size-3.5 text-muted-foreground" /></span>}
    </button>
    <Dialog open={open} onOpenChange={setOpen}><DialogContent className="max-h-[92vh] w-auto max-w-[92vw] gap-2 p-2 sm:max-w-[92vw]">
      <DialogTitle className="px-1 text-xs font-normal text-muted-foreground">{image.name}</DialogTitle>
      {source.data && <img src={source.data} alt={image.name} decoding="async" className="max-h-[84vh] max-w-full rounded-md object-contain" />}
    </DialogContent></Dialog>
  </>;
});

const WorkRow = memo(function WorkRow({entry, t}: {entry: WorkEntry; t: Copy}) {
  const [expanded, setExpanded] = useState(false);
  const canExpand = !!entry.body;
  const Icon = entry.icon;
  // Selecting text in the expanded body must not collapse the row.
  const toggle = canExpand ? {role: "button" as const, tabIndex: 0, onClick: (event: MouseEvent) => {if (!(event.target as Element).closest("[data-work-body]")) setExpanded(value => !value);}, onKeyDown: (event: KeyboardEvent) => {if (event.key === "Enter" || event.key === " ") {event.preventDefault(); setExpanded(value => !value);}}} : {};
  return <div className={cn("flex flex-col rounded-md px-0.5 py-0.5 transition-colors", canExpand && "cursor-pointer hover:bg-accent/20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70")} {...toggle}>
    <div className="flex select-none items-center gap-1.5">
      <span className={cn("flex size-5 shrink-0 items-center justify-center", entry.error ? "text-destructive" : "text-muted-foreground/65")}><Icon className="block size-3.5 shrink-0 stroke-[1.8] opacity-80" aria-hidden /></span>
      <div className="flex min-w-0 flex-1 items-center gap-1.5">
        <p className="flex w-full min-w-0 items-baseline gap-1.5 text-[12px] leading-5">
          <span className={cn("min-w-0 shrink truncate font-medium", entry.error ? "text-destructive" : "text-foreground/82")}>{entry.heading}</span>
          {entry.preview && <span className="min-w-0 flex-1 truncate text-muted-foreground/55">{entry.preview}</span>}
        </p>
        <div className="flex shrink-0 items-center gap-px text-muted-foreground/55">
          <span className="flex size-4 shrink-0 items-center justify-center">{canExpand ? <ChevronDownIcon className={cn("size-3 shrink-0 opacity-70 transition-transform duration-200", expanded && "rotate-180")} aria-hidden /> : null}</span>
          <span className="flex size-4 shrink-0 items-center justify-center">{entry.state === "failed" ? <XIcon className="block size-3 shrink-0 text-destructive" aria-label={t.statusFailed} /> : entry.state === "done" ? <CheckIcon className="block size-3 shrink-0" aria-label={t.statusDone} /> : entry.state === "running" ? <Spinner className="size-3" /> : null}</span>
        </div>
      </div>
    </div>
    {expanded && entry.body && <div data-work-body className="mt-1 ms-7 cursor-default border-s border-border/45 ps-3 pt-0.5">
      <pre className="max-h-64 cursor-text select-text overflow-auto whitespace-pre-wrap break-words font-mono text-[11px] leading-relaxed text-muted-foreground">{entry.body}</pre>
    </div>}
  </div>;
});

/** Images go to the agent as images. Documents become project references the agent reads. */
const imageType = /^image\/(png|jpeg|webp|gif)$/;
const emptySettings: ModelSettings = {};
/**
 * The agent and model a conversation's next round runs on: the person's choice in the composer,
 * else the conversation's own, else the first current model of a runnable agent.
 */
export function useRoundAgent(projectId: string, threadId: string, chosen?: ModelChoice, chosenSettings?: ModelSettings) {
  const providers = useQuery(agentProvidersQuery);
  const {disabled} = useDisabledAgents();
  const saved = useQuery({queryKey: ["studio-thread-agent", projectId, threadId], queryFn: () => threadAgent({data: {projectId, threadId}}), staleTime: Infinity, enabled: !!threadId});
  // A branch with a session keeps its provider, like a T3 Code thread. Other agents start on a new branch.
  const lockedTo = saved.data?.locked ? saved.data.provider : undefined;
  // A conversation already on an agent keeps it even after that agent is switched off in Settings.
  const pickable = useMemo(
    () => providers.data?.filter((item: AgentProviderStatus) => lockedTo ? item.provider === lockedTo : !disabled.includes(item.provider)) ?? emptyProviders,
    [providers.data, lockedTo, disabled],
  );
  const ready = useMemo(() => pickable.filter(agentRunnable), [pickable]);
  const selection = useMemo(() => {
    const available = (value?: {provider: AgentProvider; model: string}) => value && ready.some(item => item.provider === value.provider && item.models.some(model => model.id === value.model)) ? value : undefined;
    // New branches start on the first current model, which is Opus 5.5 when Claude is available.
    const firstCurrent = ready.flatMap(item => item.models.filter(model => !model.legacy).map(model => ({provider: item.provider, model: model.id})))[0];
    return available(chosen) ?? available(saved.data ?? undefined) ?? firstCurrent ?? (ready[0] ? {provider: ready[0].provider, model: ready[0].models[0]!.id} : undefined);
  }, [ready, chosen, saved.data]);
  const selectedModel = useMemo(
    () => selection ? ready.find(item => item.provider === selection.provider)?.models.find(model => model.id === selection.model) : undefined,
    [ready, selection],
  );
  const settings = useMemo(
    () => chosenSettings ?? (saved.data && selection && saved.data.provider === selection.provider && saved.data.model === selection.model ? saved.data.settings : emptySettings),
    [chosenSettings, saved.data, selection],
  );
  const resolvedSettings = useMemo(
    () => Object.fromEntries((selectedModel?.settings ?? []).map(setting => [setting.id, settingValue(setting, settings)])),
    [selectedModel, settings],
  );
  return {loaded: !!providers.data, lockedTo, pickable, ready, selection, selectedModel, settings, resolvedSettings};
}

const documentName = /\.(pdf|svg|txt|md|json)$/i;
const Composer = memo(function Composer({projectId, threadId, branch, running, canCritique, ensureGrant, t}: {projectId: string; threadId: string; branch: StudioBranch; running?: RoundSummary; canCritique: boolean; ensureGrant: (then: () => void) => void; t: Copy}) {
  const queryClient = useQueryClient();
  const file = useRef<HTMLInputElement>(null);
  // Passive cache subscription: RoundTurn already drives the 1s poll for the running round.
  const activity = useRoundActivity(projectId, running?.id, true, false);
  const draft = useComposerDraft(projectId, threadId);
  const {text: request, setText: setRequest, files: attachments} = draft;
  const [dragging, setDragging] = useState(false);
  const [chosen, setChosen] = useState<ModelChoice>();
  const [chosenSettings, setChosenSettings] = useState<ModelSettings>();
  const chooseModel = useCallback((next: ModelChoice) => {setChosen(next); setChosenSettings({});}, []);
  const {loaded, lockedTo, pickable, ready, selection, selectedModel, settings, resolvedSettings} = useRoundAgent(projectId, threadId, chosen, chosenSettings);
  const events = running ? activity.data?.events ?? emptyRoundEvents : emptyRoundEvents;
  const {approvals, approval, question} = useMemo(() => {
    const resolved = new Set(events.flatMap(event => event.type === "approval-resolved" ? [event.requestId] : []));
    const pendingApprovals = events.filter((event): event is ApprovalEvent => event.type === "approval" && !resolved.has(event.requestId));
    const answeredQuestions = new Set(events.flatMap(event => event.type === "question-answered" ? [event.requestId] : []));
    const openQuestion = events.find((event): event is QuestionEvent => event.type === "question" && !answeredQuestions.has(event.requestId));
    return {approvals: pendingApprovals, approval: pendingApprovals[0], question: openQuestion};
  }, [events]);
  const queued = useQuery({
    queryKey: ["studio-queued", projectId, threadId],
    queryFn: () => queuedRequests({data: {projectId, threadId}}),
    retry: false,
    refetchInterval: query => {
      if (!running) return false;
      if (query.state.status === "error") return pollBackoff(query.state.fetchFailureCount);
      return 2_000;
    },
  });
  const start = useMutation({
    mutationFn: async (kind: "request" | "critique") => {
      const sent = kind === "request" ? attachments : [];
      const data = new FormData();
      data.set("projectId", projectId); data.set("threadId", threadId); data.set("kind", kind);
      data.set("request", kind === "critique" ? t.critiqueRequest : request);
      data.set("provider", selection!.provider); data.set("model", selection!.model); data.set("settings", JSON.stringify(resolvedSettings));
      for (const item of sent) data.append("attachments", item.file);
      await startRound({data});
      return sent;
    },
    onSuccess: async (sent, kind) => {
      // Sending is what clears a draft. Leaving the conversation keeps it.
      if (kind === "request") clearComposerDraft(projectId, threadId, sent);
      await queryClient.invalidateQueries({queryKey: ["studio-rounds", projectId]});
      await queryClient.invalidateQueries({queryKey: ["studio-threads"]});
    },
  });
  const answer = useMutation({mutationFn: (value: {requestId: string; decision: "accept" | "decline"}) => answerApproval({data: {roundId: running!.id, ...value}}), onSuccess: () => activity.refetch()});
  const reply = useMutation({mutationFn: (value: {requestId: string; answers: Record<string, string>}) => answerQuestion({data: {roundId: running!.id, ...value}}), onSuccess: () => activity.refetch()});
  const interrupt = useMutation({mutationFn: () => interruptRound({data: {roundId: running!.id}})});
  // Follow-ups typed while the agent works wait their turn. Files go with a message sent after it finishes.
  // A follow-up steers the running agent, as in T3 Code. While Studio builds between turns there is
  // nothing to steer, so it waits in the queue instead, as it does when the person asks for that.
  const follow = useMutation({mutationFn: async (mode: "steer" | "queue") => {
    if (mode === "steer") {
      try { await steerRound({data: {roundId: running!.id, request}}); return; }
      catch (error) { if (!(error instanceof Error && failureCode(error.message) === "ARCH_STEER_UNAVAILABLE")) throw error; }
    }
    await queueRequest({data: {projectId, threadId, request, provider: selection!.provider, model: selection!.model, settings: resolvedSettings}});
  }, onSuccess: async () => {clearComposerDraft(projectId, threadId, []); await Promise.all([queued.refetch(), activity.refetch()]);}});
  const unqueue = useMutation({mutationFn: (id: string) => cancelQueuedRequest({data: {projectId, threadId, id}}), onSuccess: () => queued.refetch()});
  const sendQueued = useMutation({mutationFn: (id: string) => sendQueuedRequest({data: {projectId, threadId, id}}), onSuccess: async () => {await queued.refetch(); await queryClient.invalidateQueries({queryKey: ["studio-rounds", projectId]}); await queryClient.invalidateQueries({queryKey: ["studio-threads"]});}});
  // At most 20 files. Thumbnails are made only for files that fit, so none leak.
  const addFiles = (files: Iterable<File>) => draft.attach([...files].filter(item => imageType.test(item.type) ? item.size <= 10 * 1024 * 1024 : documentName.test(item.name) && item.size <= 100 * 1024 * 1024).slice(0, Math.max(0, 20 - attachments.length)).map((item): DraftAttachment => ({file: item, url: imageType.test(item.type) ? URL.createObjectURL(item) : null})));
  const removeAttachment = draft.detach;
  const canSend = !running && !start.isPending && !!selection && !!request.trim();
  const canFollow = !!running && !follow.isPending && !!selection && !!request.trim() && !attachments.length;
  const send = () => {if (canFollow) follow.mutate("steer"); else if (canSend) {requestThreadNotifications(); ensureGrant(() => start.mutate("request"));}};
  const drop = (event: DragEvent) => {event.preventDefault(); setDragging(false); addFiles(event.dataTransfer.files);};
  return <form className="mx-auto w-full min-w-0 max-w-3xl" onSubmit={event => {event.preventDefault(); send();}} onDragOver={event => {event.preventDefault(); setDragging(true);}} onDragLeave={() => setDragging(false)} onDrop={drop}>
    {!!queued.data?.length && <ul aria-label={t.queued} className="mb-2 grid gap-1">{queued.data.map(item => <li key={item.id} data-studio-queued className="flex min-w-0 items-center gap-2 rounded-xl border border-border/65 bg-muted/20 py-1 pr-1 pl-3 text-xs">
      <span className="shrink-0 text-[11px] font-medium uppercase tracking-wide text-muted-foreground">{t.queued}</span>
      <span className="min-w-0 flex-1 truncate text-foreground/85" title={item.request}>{item.request}</span>
      {!running && <Button type="button" size="xs" variant="ghost" disabled={sendQueued.isPending} onClick={() => ensureGrant(() => sendQueued.mutate(item.id))}>{t.sendNow}</Button>}
      <Button type="button" size="icon-xs" variant="ghost" aria-label={`${t.removeQueued}: ${item.request}`} title={t.removeQueued} disabled={unqueue.isPending} onClick={() => unqueue.mutate(item.id)}><XIcon /></Button>
    </li>)}</ul>}
    <div className="chat-composer-glass-shell relative mx-auto w-full max-w-3xl">
      <div className="chat-composer-glass-host relative z-10 w-full rounded-[22px]">
        <div className="group relative z-10 rounded-[22px] p-px">
          <div className={cn("rounded-[20px] transition-[background-color] duration-200", dragging && "bg-accent/45 ring-1 ring-primary/70")}>
            {approval && <div className="rounded-t-[19px] border-b border-border/65 bg-muted/20">
              <div className="px-4 py-3.5 sm:px-5 sm:py-4">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-sm uppercase tracking-[0.2em]">{t.pendingApproval}</span>
                  <span className="text-sm font-medium">{approval.kind === "command" ? t.commandApproval : approval.kind === "file-read" ? t.fileReadApproval : approval.kind === "file-change" ? t.fileChangeApproval : approval.title}</span>
                  {approvals.length > 1 && <span className="text-xs text-muted-foreground">1/{approvals.length}</span>}
                </div>
                {approval.detail && <div className="mt-3 rounded-lg border border-border/65 bg-background/70 p-3">
                  <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-words font-mono text-xs leading-relaxed text-foreground">{approval.detail.split(`${branch.directory}/`).join("")}</pre>
                </div>}
              </div>
            </div>}
            {!approval && question && <QuestionCard key={question.requestId} question={question} pending={reply.isPending} stopping={interrupt.isPending} answer={answers => reply.mutate({requestId: question.requestId, answers})} stop={() => interrupt.mutate()} t={t} />}
            {!approval && !question && <div className="relative px-3 pb-2 pt-3.5 sm:px-4 sm:pt-4">
              {!!attachments.length && <div className="mb-3 flex flex-wrap gap-2">{attachments.map(item => <div key={`${item.file.name}:${item.file.size}:${item.file.lastModified}`} className={cn("relative h-16 overflow-hidden rounded-lg border border-border/80 bg-background", item.url ? "w-16" : "flex w-40 items-center gap-2 px-2.5 pr-7")}>
                {item.url ? <img src={item.url} alt={item.file.name} className="h-full w-full object-cover" /> : <><FileTextIcon className="size-4 shrink-0 text-muted-foreground" /><span className="min-w-0 truncate text-xs text-foreground/80" title={item.file.name}>{item.file.name}</span></>}
                <Button type="button" variant="ghost" size="icon-xs" className="absolute right-1 top-1 bg-background/80 hover:bg-background/90" onClick={() => removeAttachment(item)} aria-label={`${t.removeFile}: ${item.file.name}`}><XIcon /></Button>
              </div>)}</div>}
              <textarea aria-label={t.composerPlaceholder} placeholder={running ? t.steerPlaceholder : t.composerPlaceholder} value={request} onChange={event => setRequest(event.target.value)} onPaste={event => addFiles(event.clipboardData.files)} onKeyDown={event => {if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {event.preventDefault(); send();}}} rows={3} maxLength={20000} className="block max-h-50 min-h-17.5 w-full resize-none overflow-y-auto whitespace-pre-wrap bg-transparent text-[16px] leading-relaxed text-foreground placeholder:text-muted-foreground/35 focus:outline-none sm:text-[14px]" />
            </div>}
            {!approval && question ? null : approval ? <div className="flex items-center justify-end gap-2 px-2.5 pb-2.5 sm:px-3 sm:pb-3">
              <Button type="button" size="sm" variant="ghost" disabled={interrupt.isPending} onClick={() => interrupt.mutate()}>{t.interrupt}</Button>
              <Button type="button" size="sm" variant="outline" disabled={answer.isPending} onClick={() => answer.mutate({requestId: approval.requestId, decision: "decline"})}>{t.decline}</Button>
              <Button type="button" size="sm" disabled={answer.isPending} onClick={() => answer.mutate({requestId: approval.requestId, decision: "accept"})}>{t.approve}</Button>
            </div>
            : <div className="flex min-w-0 flex-nowrap items-center justify-between gap-2 px-2.5 pb-2.5 sm:px-3 sm:pb-3">
              <div className="-m-1 flex min-w-0 flex-1 items-center gap-1 overflow-x-auto p-1 [scrollbar-width:none]">
                {!ready.length && loaded ? <Button type="button" size="sm" variant="ghost" title={t.setUpAgents} onClick={() => openSettings("agents")} className="shrink-0 gap-2 px-2 text-muted-foreground"><CircleAlertIcon className="size-4" />{t.noProvider}</Button>
: <>
                  {loaded && <ModelPicker providers={pickable} value={selection} lockedTo={lockedTo} onChange={chooseModel} t={t} />}
                  <TraitsPicker model={selectedModel} settings={settings} onChange={setChosenSettings} t={t} />
                </>}
                <Button type="button" size="icon-sm" variant="ghost" className="rounded-full text-muted-foreground" aria-label={t.attachFiles} title={t.attachFiles} onClick={() => file.current?.click()}><PaperclipIcon /></Button>
                <input ref={file} type="file" multiple accept="image/png,image/jpeg,image/webp,image/gif,.pdf,.svg,.txt,.md,.json" className="sr-only" tabIndex={-1} onChange={event => {addFiles(event.target.files ?? []); event.target.value = "";}} />
                <Button type="button" size="sm" variant="ghost" className="rounded-full text-muted-foreground" disabled={!!running || start.isPending || !selection || !canCritique} onClick={() => start.mutate("critique")}><ScanSearchIcon />{t.critique}</Button>
              </div>
              <div className="flex shrink-0 items-center justify-end gap-2">
                {running && !!request.trim() && <Button type="button" size="icon-sm" variant="ghost" className="rounded-full text-muted-foreground" disabled={!canFollow} aria-label={t.queueMessage} title={t.queueMessage} onClick={() => follow.mutate("queue")}><ClockIcon /></Button>}
                {running && !!request.trim() && <button type="submit" disabled={!canFollow} aria-label={t.sendNow} title={attachments.length ? t.queueNoFiles : t.sendNow} className="flex size-8 cursor-pointer items-center justify-center rounded-full bg-primary/90 text-primary-foreground shadow-xs transition-all duration-150 hover:scale-105 hover:bg-primary disabled:pointer-events-none disabled:opacity-30">
                  {follow.isPending ? <Spinner className="size-3.5" /> : <svg width="14" height="14" viewBox="0 0 14 14" fill="none" aria-hidden="true"><path d="M7 11.5V2.5M7 2.5L3 6.5M7 2.5L11 6.5" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" /></svg>}
                </button>}
                {running ? <button type="button" onClick={() => interrupt.mutate()} disabled={interrupt.isPending} aria-label={t.interrupt} className="flex size-8 cursor-pointer items-center justify-center rounded-full bg-destructive/90 text-white shadow-xs transition-all duration-150 hover:scale-105 hover:bg-destructive disabled:opacity-50">
                  <svg width="12" height="12" viewBox="0 0 12 12" fill="currentColor" aria-hidden="true"><rect x="2" y="2" width="8" height="8" rx="1.5" /></svg>
                </button>
                : <button type="submit" disabled={!canSend} aria-label={t.send} className="relative isolate flex h-9 w-9 items-center justify-center overflow-hidden rounded-full bg-primary/90 text-primary-foreground shadow-xs transition-all duration-150 enabled:cursor-pointer hover:scale-105 hover:bg-primary disabled:pointer-events-none disabled:opacity-30 disabled:shadow-none sm:h-8 sm:w-8">
                  {start.isPending ? <Spinner className="size-3.5" /> : <svg width="14" height="14" viewBox="0 0 14 14" fill="none" aria-hidden="true"><path d="M7 11.5V2.5M7 2.5L3 6.5M7 2.5L11 6.5" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" /></svg>}
                </button>}
              </div>
            </div>}
          </div>
        </div>
      </div>
    </div>
    {running && !!attachments.length && <p className="px-4 pt-2 text-xs text-muted-foreground">{t.queueNoFiles}</p>}
    {(start.error ?? answer.error ?? reply.error ?? follow.error ?? unqueue.error ?? sendQueued.error) && <StudioFailure className="px-4 pt-2 text-xs text-destructive" error={(start.error ?? answer.error ?? reply.error ?? follow.error ?? unqueue.error ?? sendQueued.error)!} />}
  </form>;
});

/**
 * A question the agent asked mid-turn, following T3 Code's ComposerPendingUserInputPanel (MIT).
 * Options are suggestions; a typed answer replaces them.
 */
function QuestionCard({question, pending, stopping, answer, stop, t}: {question: QuestionEvent; pending: boolean; stopping: boolean; answer: (answers: Record<string, string>) => void; stop: () => void; t: Copy}) {
  const [picked, setPicked] = useState<Record<string, string[]>>({});
  const [typed, setTyped] = useState<Record<string, string>>({});
  const answers = Object.fromEntries(question.questions.map(item => [item.id, typed[item.id]?.trim() || (picked[item.id] ?? []).join(", ")]));
  const complete = question.questions.every(item => answers[item.id]);
  const pick = (id: string, label: string, multiple: boolean) => setPicked(current => {
    const chosen = current[id] ?? [];
    return {...current, [id]: chosen.includes(label) ? chosen.filter(value => value !== label) : multiple ? [...chosen, label] : [label]};
  });
  const submit = () => {if (complete && !pending) answer(answers);};
  return <div data-studio-question>
    <div className="rounded-t-[19px] border-b border-border/65 bg-muted/20 px-4 py-3.5 sm:px-5 sm:py-4">
      <span className="flex items-center gap-1.5 text-sm uppercase tracking-[0.2em]"><MessageCircleQuestionIcon className="size-4" aria-hidden />{t.agentQuestion}</span>
      {question.questions.map(item => <fieldset key={item.id} className="mt-3 grid min-w-0 gap-2">
        <legend className="mb-2 text-sm font-medium text-foreground">{item.question}</legend>
        {!!item.options.length && <div className="grid gap-1">{item.options.map(option => {
          const selected = (picked[item.id] ?? []).includes(option.label) && !typed[item.id]?.trim();
          return <button type="button" key={option.label} aria-pressed={selected} onClick={() => {setTyped(current => ({...current, [item.id]: ""})); pick(item.id, option.label, item.multiSelect);}} className={cn("flex w-full min-w-0 flex-col items-start rounded-lg border px-3 py-2 text-left transition-colors", selected ? "border-primary/70 bg-primary/8" : "border-border/65 bg-background/70 hover:bg-accent/40")}>
            <span className="text-sm text-foreground">{option.label}</span>
            {option.description && <span className="text-xs text-muted-foreground">{option.description}</span>}
          </button>;
        })}</div>}
        <Input aria-label={`${item.header}: ${t.ownAnswer}`} placeholder={t.ownAnswer} value={typed[item.id] ?? ""} maxLength={4000} onChange={event => setTyped(current => ({...current, [item.id]: event.target.value}))} onKeyDown={event => {if (event.key === "Enter" && !event.nativeEvent.isComposing) {event.preventDefault(); submit();}}} />
      </fieldset>)}
    </div>
    <div className="flex items-center justify-end gap-2 px-2.5 py-2.5 sm:px-3 sm:pb-3">
      <Button type="button" size="sm" variant="ghost" disabled={stopping} onClick={stop}>{t.interrupt}</Button>
      <Button type="button" size="sm" disabled={!complete || pending} onClick={submit}>{t.sendAnswer}</Button>
    </div>
  </div>;
}
