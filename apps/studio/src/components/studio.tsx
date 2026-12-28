import { threadTitle } from "../lib/thread-title";
import { notifyThreadOutcomes } from "../lib/thread-notifications";
import { StudioFailure } from "./studio-failure";
import { failureLine } from "../lib/studio-errors";
import type { ReviewNote } from "@arch/project";
import { ArchMark } from "@arch/ui/components/arch-logo";
import { Button } from "@arch/ui/components/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@arch/ui/components/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger, DropdownMenuRadioGroup, DropdownMenuRadioItem } from "@arch/ui/components/dropdown-menu";
import { Field, FieldLabel } from "@arch/ui/components/field";
import { Input } from "@arch/ui/components/input";
import { ProjectLayout, ProjectPage, projectIconButton } from "@arch/ui/components/project-layout";
import { Textarea } from "@arch/ui/components/textarea";
import { useHotkey } from "@arch/ui/hooks/use-hotkey";
import { useIsMobile } from "@arch/ui/hooks/use-mobile";
import { UiLabelsProvider } from "@arch/ui/lib/ui-labels";
import { cn } from "@arch/ui/lib/utils";
import type { ViewerEditing, ViewerInstance } from "@arch/viewer-ui";
import type { PlanEdits } from "@arch/viewer/plan/edits";
import { useForm } from "@tanstack/react-form";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowUpRightIcon, CheckIcon, ChevronsUpDownIcon, HammerIcon, FolderOpenIcon, FolderPlusIcon, MoreHorizontalIcon, MenuIcon, PackageOpenIcon, PanelLeftIcon, PlusIcon, SearchIcon, SettingsIcon, SquarePenIcon } from "lucide-react";
import { type ReactNode, type RefObject, Suspense, lazy, memo, useCallback, useMemo, useRef, useState } from "react";
import { revealInFolder, startRound, buildGrant, buildVersion, catalog, assetLibrary, importAsset, searchAssets, projectEdits, saveEdits, createClient, createThread, threadList, updateThread, grantBuilds, makePrimary, openProjectFolder, openVersion, projectDetails, revokeBuilds, saveNote } from "../lib/server";
import { VIEWER_MISMATCH, type StudioBranch, type StudioClient, type StudioProjectDetails, type StudioProjectSummary, type StudioThread, type StudioVersion } from "../lib/model";
import { type Locale, studioText } from "../lib/messages";
import { useStudioFormat, useStudioLocale } from "../lib/locale";
import { DesktopUpdates } from "./desktop-updates";
import { closeSettings, openSettings, type SettingsSection, useSettingsSection } from "../lib/settings";
import { dismissOpenedProjectFile, useOpenedProjectFile } from "../lib/opened-project-file";
import { revokeComposerAttachments, saveComposerDraft } from "../lib/composer-draft";
import { Rounds, branchVersions, useRoundAgent, versionChange } from "./rounds";
import { ProjectBadge, type ThreadActionHandler, ThreadList } from "./thread-sidebar";
import { ProjectPanel } from "./project-panel";
import { projectFileCount, projectFiles } from "./project-files-data";
import { pollBackoff } from "./query-helpers";

const LazyViewerSurface = lazy(() => import("./studio-viewer-surface"));
const LazyCompare = lazy(() => import("./compare").then(m => ({default: m.Compare})));
const LazySettingsPage = lazy(() => import("./settings").then(m => ({default: m.SettingsPage})));
const LazySettingsNav = lazy(() => import("./settings").then(m => ({default: m.SettingsNav})));
const LazyAgentSetupCard = lazy(() => import("./settings").then(m => ({default: m.AgentSetupCard})));
const LazyProjectFiles = lazy(() => import("./project-files").then(m => ({default: m.ProjectFiles})));
const LazyAddFiles = lazy(() => import("./project-files").then(m => ({default: m.AddFiles})));
const LazyNewProject = lazy(() => import("./new-project").then(m => ({default: m.NewProject})));
const LazyOpenProject = lazy(() => import("./share-project").then(m => ({default: m.OpenProject})));
const LazyShareProject = lazy(() => import("./share-project").then(m => ({default: m.ShareProject})));
const LazySourceSetup = lazy(() => import("./source-setup").then(m => ({default: m.SourceSetup})));
const LazyIntakeOverview = lazy(() => import("./intake-overview").then(m => ({default: m.IntakeOverview})));
const LazyWorkPlan = lazy(() => import("./intake-overview").then(m => ({default: m.WorkPlan})));
const LazyProjectSetup = lazy(() => import("./project-setup").then(m => ({default: m.ProjectSetup})));
const LazyProjectHome = lazy(() => import("./project-home").then(m => ({default: m.ProjectHome})));
const LazyProjectRecovery = lazy(() => import("./project-recovery").then(m => ({default: m.ProjectRecovery})));

let viewerWarmed = false;
function warmViewer() {
  if (viewerWarmed) return;
  viewerWarmed = true;
  void import("./studio-viewer-surface");
  // Pass empty assetBase so Studio never prefetches the hosted app's `/viewer/library/index.json`.
  void import("@arch/viewer-ui/model").then(m => m.preloadViewer(null, ""));
}

type Copy = typeof studioText.en;
type Section = "rounds" | "preview" | "intake" | "work" | "files" | "compare" | "source" | "outputs" | "notes";
type Filter = {kind: "all"} | {kind: "client"; id: string} | {kind: "project"; id: string};

const emptyThreads: StudioThread[] = [];
const emptyProjects: StudioProjectSummary[] = [];
const emptyClients: StudioClient[] = [];
const emptyVersions: StudioVersion[] = [];
const emptyBranches: StudioBranch[] = [];
const emptyReferences: StudioVersion["references"] = [];
const projectDetailsCache = new Map<string, { revision: string; details: StudioProjectDetails }>();
let threadListSnapshot: { revision: string; threads: StudioThread[] } | undefined;
const PROJECT_DETAILS_CACHE_LIMIT = 32;
function cacheProjectDetails(projectId: string, revision: string, details: StudioProjectDetails) {
  projectDetailsCache.delete(projectId);
  projectDetailsCache.set(projectId, { revision, details });
  while (projectDetailsCache.size > PROJECT_DETAILS_CACHE_LIMIT) {
    projectDetailsCache.delete(projectDetailsCache.keys().next().value!);
  }
}
const recent = (item: StudioThread) => [item.latestCompletedAt, item.latestRequestAt, item.createdAt].filter(Boolean).sort().at(-1) ?? "";

export function Studio() {
  const {locale, selectLocale} = useStudioLocale();
  const t = studioText[locale];
  const uiLabels = useMemo(() => ({
    close: t.close,
    loading: t.loading,
    toggleSidebar: t.toggleSidebar,
    navigation: t.mobileTitle,
    navigationDescription: t.mobileDescription,
    scrollToEnd: t.scrollToEnd,
    scrollToStart: t.scrollToStart,
  }), [t]);
  return <UiLabelsProvider value={uiLabels}><Shell t={t} locale={locale} changeLocale={selectLocale} /></UiLabelsProvider>;
}

/** Threads from every project in one list, as in T3 Code. Opening one puts you on its project. */
function Shell({t, locale, changeLocale}: {t: Copy; locale: Locale; changeLocale: (locale: Locale) => void}) {
  const queryClient = useQueryClient();
  // `home` opens the project itself rather than one of its conversations.
  const [selection, setSelection] = useState<{threadId?: string; projectId?: string; home?: boolean}>({});
  const [sections, setSections] = useState<Record<string, Section>>({});
  const [filter, setFilter] = useState<Filter>({kind: "all"});
  const [folderOpen, setFolderOpen] = useState(false);
  const [directory, setDirectory] = useState("");
  const [folderError, setFolderError] = useState(false);
  const [choosingFolder, setChoosingFolder] = useState(false);
  const [creatingClient, setCreatingClient] = useState(false);
  const [newProjectOpen, setNewProjectOpen] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [mobileOpen, setMobileOpen] = useState(false);
  const isMobile = useIsMobile();
  const searchInput = useRef<HTMLInputElement>(null);

  const threadRef = useRef<StudioThread | undefined>(undefined);
  const visit = useCallback((target: StudioThread | undefined) => {
    if (target) void updateThread({data: {projectId: target.projectId, threadId: target.id, action: {kind: "visit"}}});
  }, []);
  // Leaving a thread marks what you saw there as read, as does opening one.
  const select = useCallback((next: StudioThread) => {
    if (threadRef.current?.id !== next.id) visit(threadRef.current);
    visit(next);
    setSelection({threadId: next.id});
    setMobileOpen(false);
  }, [visit]);

  const studio = useQuery({
    queryKey: ["studio-catalog"],
    queryFn: () => catalog(),
    retry: false,
    refetchInterval: query => query.state.status === "error" ? pollBackoff(query.state.fetchFailureCount) : 15_000,
  });
  const threads = useQuery({
    queryKey: ["studio-threads"],
    queryFn: async () => {
      const previous = queryClient.getQueryData<StudioThread[]>(["studio-threads"]);
      const snapshot = threadListSnapshot;
      const response = await threadList({data: snapshot ? {revision: snapshot.revision} : undefined});
      if (response.unchanged && snapshot) return snapshot.threads;
      const next = response.unchanged
        ? await threadList().then(full => full.unchanged ? (previous ?? []) : full.threads)
        : response.threads;
      threadListSnapshot = {revision: response.revision, threads: next};
      notifyThreadOutcomes(previous, next, t, select);
      return next;
    },
    retry: false,
    refetchInterval: query => {
      if (query.state.status === "error") return pollBackoff(query.state.fetchFailureCount);
      return query.state.data?.some(item => !item.archivedAt && (item.status === "working" || item.status === "waiting")) ? 2_000 : 5_000;
    },
  });

  const data = studio.data;
  const projects = data?.projects ?? emptyProjects;
  const clients = data?.clients ?? emptyClients;
  // Archived threads only appear on their own shelf, where they can be restored.
  const {all, archivedThreads} = useMemo(() => {
    const live: StudioThread[] = [];
    const archived: StudioThread[] = [];
    for (const item of threads.data ?? emptyThreads) {
      if (item.archivedAt) archived.push(item);
      else live.push(item);
    }
    return {all: live, archivedThreads: archived};
  }, [threads.data]);
  // Stable between polls so typing in the sidebar search box never invalidates ThreadCard memoization.
  const now = threads.dataUpdatedAt || Date.now();
  // A selected project without a thread id opens its oldest thread once the list has it.
  // With nothing chosen yet, open the most recently active thread, as T3 Code opens recent work.
  const thread = useMemo(() => {
    if (selection.home) return undefined;
    if (selection.threadId) {
      const exact = all.find(item => item.id === selection.threadId);
      if (exact) return exact;
    }
    if (selection.projectId) {
      return all.filter(item => item.projectId === selection.projectId).sort((a, b) => a.createdAt.localeCompare(b.createdAt))[0];
    }
    if (selection.threadId) return undefined;
    return [...all].sort((a, b) => recent(b).localeCompare(recent(a)))[0];
  }, [selection.home, selection.threadId, selection.projectId, all]);
  threadRef.current = thread;

  const project = useMemo(
    () => projects.find(item => item.id === (thread?.projectId ?? selection.projectId)),
    [projects, thread?.projectId, selection.projectId],
  );
  const projectThreads = useMemo(
    () => project ? all.filter(item => item.projectId === project.id) : emptyThreads,
    [all, project],
  );
  const allRef = useRef(all);
  allRef.current = all;

  const sectionKey = thread?.id ?? project?.id ?? "";
  const sectionKeyRef = useRef(sectionKey);
  sectionKeyRef.current = sectionKey;
  const section = sections[sectionKey] ?? "rounds";
  const setSection = useCallback((value: Section) => {
    setSections(current => ({...current, [sectionKeyRef.current]: value}));
  }, []);

  const openHome = useCallback((projectId: string) => {
    visit(threadRef.current);
    setSelection({projectId, home: true});
    setSections(current => ({...current, [projectId]: "intake"}));
    setMobileOpen(false);
  }, [visit]);

  const openUnconnectedProject = useCallback((projectId: string) => {
    setSelection({projectId});
    setMobileOpen(false);
  }, []);

  const act = useMutation({
    mutationFn: ({target, action}: {target: StudioThread; action: Exclude<Parameters<ThreadActionHandler>[1], {kind: "newThread"}>}) =>
      updateThread({data: {projectId: target.projectId, threadId: target.id, action}}),
    onSuccess: (_result, {target, action}) => {
      if (action.kind === "archive") revokeComposerAttachments(target.projectId, target.id);
      return queryClient.invalidateQueries({queryKey: ["studio-threads"]});
    },
  });
  const create = useMutation({
    mutationFn: ({draft: _draft, ...input}: {projectId: string; branch?: string; fromCheckpoint?: string; draft?: string}) => createThread({data: input}),
    onSuccess: async (value, input) => {
      await queryClient.invalidateQueries({queryKey: ["studio-threads"]});
      visit(threadRef.current);
      if (input.draft) saveComposerDraft(input.projectId, value.threadId, input.draft);
      setSelection({threadId: value.threadId, projectId: input.projectId});
      setSections(current => ({...current, [value.threadId]: "rounds"}));
    },
  });
  const actMutate = act.mutate;
  const createMutate = create.mutate;
  const handle = useCallback<ThreadActionHandler>((target, action) => {
    if (action.kind === "newThread") createMutate({projectId: target.projectId, branch: target.branch});
    else actMutate({target, action});
  }, [actMutate, createMutate]);

  const openFolder = useMutation({
    mutationFn: (directory: string) => openProjectFolder({data: {directory}}),
    onSuccess: async value => {
      await Promise.all([
        queryClient.invalidateQueries({queryKey: ["studio-catalog"]}),
        queryClient.invalidateQueries({queryKey: ["studio-threads"]}),
        queryClient.invalidateQueries({queryKey: ["studio-project", value.projectId]}),
        queryClient.invalidateQueries({queryKey: ["studio-rounds", value.projectId]}),
        queryClient.invalidateQueries({queryKey: ["studio-edits", value.projectId]}),
      ]);
      setSelection({projectId: value.projectId, home: true});
      setFolderOpen(false);
    },
  });
  const openFolderRef = useRef(openFolder);
  openFolderRef.current = openFolder;
  const choosingFolderRef = useRef(choosingFolder);
  choosingFolderRef.current = choosingFolder;
  const chooseFolder = useCallback(async () => {
    if (choosingFolderRef.current || openFolderRef.current.isPending) return;
    openFolderRef.current.reset();
    setFolderError(false);
    if (!window.archDesktop) {setDirectory(""); setFolderOpen(true); return;}
    setChoosingFolder(true);
    try {
      const path = await window.archDesktop.chooseProjectDirectory();
      if (path) openFolderRef.current.mutate(path);
    } catch {setFolderError(true);} finally {setChoosingFolder(false);}
  }, []);

  const createClientMutation = useMutation({
    mutationFn: (values: {name: string}) => createClient({data: {name: values.name}}),
    onSuccess: async id => {
      setFilter({kind: "client", id});
      setCreatingClient(false);
      await queryClient.invalidateQueries({queryKey: ["studio-catalog"]});
    },
  });
  const clientForm = useForm({defaultValues: {name: ""}, onSubmit: ({value}) => {if (!createClientMutation.isPending) createClientMutation.mutate(value);}});
  const createClientReset = createClientMutation.reset;
  const clientFormReset = clientForm.reset;
  const openNewClient = useCallback(() => {createClientReset(); clientFormReset(); setCreatingClient(true);}, [createClientReset, clientFormReset]);
  const openNewProject = useCallback(() => {setMobileOpen(false); setNewProjectOpen(true);}, []);
  const openImport = useCallback(() => {setMobileOpen(false); setImportOpen(true);}, []);

  // New threads go to the filtered project, else the project you are on; otherwise you pick one.
  const targetProject = filter.kind === "project" ? filter.id : project?.sourceId ? project.id : undefined;
  const newThread = useCallback((projectId: string) => {
    const active = threadRef.current;
    createMutate({projectId, ...(active && active.projectId === projectId ? {branch: active.branch} : {})});
  }, [createMutate]);

  const toggleSidebar = useCallback(() => {
    if (isMobile) setMobileOpen(open => !open);
    else setSidebarOpen(open => !open);
  }, [isMobile]);
  useHotkey("mod+b", toggleSidebar);
  const settingsSection = useSettingsSection();
  // A project file double-clicked in Finder or Explorer opens straight into its dialog.
  const openedFile = useOpenedProjectFile();
  useHotkey("mod+,", () => settingsSection ? closeSettings() : openSettings());
  useHotkey("mod+k", () => {if (isMobile) setMobileOpen(true); else setSidebarOpen(true); requestAnimationFrame(() => searchInput.current?.focus());});
  // A plain letter would fire while moving around the 3D view with the keyboard, creating stray threads.
  useHotkey("mod+shift+o", event => {if (!(event.target instanceof Element && event.target.closest("[role=dialog],[role=menu],[role=listbox]"))) {if (targetProject) newThread(targetProject); else openNewProject();}});

  const projectId = project?.id;
  const openCurrentHome = useCallback(() => {if (projectId) openHome(projectId);}, [openHome, projectId]);
  const openVariant = useCallback((branch: string) => {
    if (!projectId) return;
    const existing = allRef.current.filter(item => item.projectId === projectId && item.branch === branch).sort((a, b) => recent(b).localeCompare(recent(a)))[0];
    if (existing) select(existing);
    else createMutate({projectId, branch});
  }, [projectId, select, createMutate]);
  const newProjectThread = useCallback((input: {branch?: string; fromCheckpoint?: string; draft?: string}) => {
    if (projectId) createMutate({projectId, ...input});
  }, [projectId, createMutate]);
  const showThread = useCallback((threadId: string, view: Section = "preview") => {
    if (!projectId) return;
    visit(threadRef.current);
    setSelection({threadId, projectId});
    setSections(current => ({...current, [threadId]: view}));
  }, [projectId, visit]);

  const toggle = useMemo(
    () => <button type="button" className={projectIconButton} onClick={toggleSidebar} aria-label={t.hideSidebar}><PanelLeftIcon /></button>,
    [toggleSidebar, t.hideSidebar],
  );
  const navigation = useMemo(
    () => isMobile || !sidebarOpen ? <button type="button" className={projectIconButton} onClick={toggleSidebar} aria-label={t.openMenu}>{isMobile ? <MenuIcon /> : <PanelLeftIcon />}</button> : undefined,
    [isMobile, sidebarOpen, toggleSidebar, t.openMenu],
  );
  const layoutLabels = useMemo(
    () => ({skipToContent: t.skipToContent, sidebar: t.sidebar, mobileTitle: t.mobileTitle, mobileDescription: t.mobileDescription}),
    [t],
  );

  const sidebar = <StudioSidebar
    t={t}
    settingsSection={settingsSection}
    searchInputRef={searchInput}
    filter={filter}
    setFilter={setFilter}
    clients={clients}
    projects={projects}
    allThreads={all}
    archivedThreads={archivedThreads}
    threadsSuccess={threads.isSuccess}
    now={now}
    selectedThreadId={thread?.id}
    selectedProjectId={!thread ? project?.id : undefined}
    targetProject={targetProject}
    createPending={create.isPending}
    createError={create.error}
    choosingFolder={choosingFolder}
    openFolderPending={openFolder.isPending}
    openFolderError={openFolder.error}
    folderOpen={folderOpen}
    folderError={folderError}
    toggle={toggle}
    selectThread={select}
    handleThreadAction={handle}
    openHome={openHome}
    openUnconnectedProject={openUnconnectedProject}
    newThread={newThread}
    openNewClient={openNewClient}
    openNewProject={openNewProject}
    openImport={openImport}
    chooseFolder={chooseFolder}
  />;

  const error = studio.isError || threads.isError;
  return <><div className="studio-shell"><ProjectLayout sidebar={sidebar} sidebarOpen={sidebarOpen} isMobile={isMobile} mobileOpen={mobileOpen} onMobileOpenChange={setMobileOpen} labels={layoutLabels}>
    {settingsSection ? <Suspense fallback={<ProjectPage title={t.settings} navigation={navigation}><p role="status" className="m-auto text-ui text-muted-foreground">{t.loading}</p></ProjectPage>}><LazySettingsPage section={settingsSection} navigation={navigation} locale={locale} changeLocale={changeLocale} restore={openImport} t={t} /></Suspense>
      : error ? <ProjectPage title={t.studio} navigation={navigation}><div className="m-auto grid gap-3"><p role="alert">{t.error}</p><Button onClick={() => {void studio.refetch(); void threads.refetch();}}>{t.retry}</Button></div></ProjectPage>
      : project ? <Project key={`${project.id}:${thread?.id ?? ""}`} project={project} thread={thread} threads={projectThreads} openThread={select} openHome={openCurrentHome} starting={create.isPending} openVariant={openVariant} t={t} navigation={navigation} section={section} setSection={setSection} newThread={newProjectThread} showThread={showThread} />
      : <ProjectPage title={t.studio} navigation={navigation}><div className="m-auto grid max-w-sm gap-4 p-6 text-center text-ui"><Suspense fallback={null}><LazyAgentSetupCard t={t} /></Suspense><p>{studio.isPending || threads.isPending ? t.loading : all.length ? t.selectThread : t.noProjects}</p><Button disabled={studio.isPending} onClick={openNewProject}>{t.newProject}</Button><Button variant="outline" onClick={openImport}>{t.openProjectFile}</Button></div></ProjectPage>}
  </ProjectLayout></div>
    {newProjectOpen && <Suspense fallback={null}><LazyNewProject open={newProjectOpen} setOpen={setNewProjectOpen} defaultClientId={filter.kind === "client" ? filter.id : project?.clientId} created={value => {openHome(value.projectId);}} t={t} /></Suspense>}
    <Dialog open={importOpen || !!openedFile} onOpenChange={open => {setImportOpen(open); if (!open) dismissOpenedProjectFile();}}><DialogContent>{(importOpen || !!openedFile) && <Suspense fallback={<p role="status" className="py-4 text-ui text-muted-foreground">{t.loading}</p>}><LazyOpenProject key={openedFile ?? "chosen"} path={openedFile ?? undefined} opened={projectId => {setImportOpen(false); dismissOpenedProjectFile(); setFilter({kind: "all"}); setSelection({projectId, home: true}); setSections(current => ({...current, [projectId]: "intake"}));}} t={t} /></Suspense>}</DialogContent></Dialog>
    <Dialog open={folderOpen} onOpenChange={open => {setFolderOpen(open); if (!open) openFolder.reset();}}><DialogContent><DialogHeader><DialogTitle>{t.openProjectFolder}</DialogTitle><DialogDescription>{t.inspectSource}</DialogDescription></DialogHeader><form autoComplete="off" className="grid gap-4" onSubmit={event => {event.preventDefault(); if (!openFolder.isPending) openFolder.mutate(directory);}}><Field><FieldLabel htmlFor="studio-open-folder">{t.folder}</FieldLabel><Input id="studio-open-folder" value={directory} onChange={event => setDirectory(event.target.value)} required maxLength={4096} disabled={openFolder.isPending} autoComplete="off" /></Field>{openFolder.error && <StudioFailure className="text-destructive" error={openFolder.error} />}<Button type="submit" disabled={openFolder.isPending}>{openFolder.isPending ? t.loading : t.register}</Button></form></DialogContent></Dialog>
    <Dialog open={creatingClient} onOpenChange={setCreatingClient}><DialogContent><DialogHeader><DialogTitle>{t.newClient}</DialogTitle></DialogHeader><form autoComplete="off" onSubmit={event => {event.preventDefault(); void clientForm.handleSubmit();}} className="grid gap-4 text-ui">
      <clientForm.Field name="name">{field => <Field className="gap-2"><FieldLabel htmlFor="studio-client-name" className="text-ui font-normal">{t.clientName}</FieldLabel><Input id="studio-client-name" name={field.name} value={field.state.value} onBlur={field.handleBlur} onChange={event => field.handleChange(event.target.value)} autoComplete="off" required maxLength={160} disabled={createClientMutation.isPending} /></Field>}</clientForm.Field>
      {createClientMutation.error && <StudioFailure className="text-destructive" error={createClientMutation.error} />}<Button type="submit" disabled={createClientMutation.isPending}>{createClientMutation.isPending ? t.loading : t.newClient}</Button></form></DialogContent></Dialog>
  </>;
}

const StudioSidebar = memo(function StudioSidebar({
  t, settingsSection, searchInputRef, filter, setFilter, clients, projects, allThreads, archivedThreads, threadsSuccess, now,
  selectedThreadId, selectedProjectId, targetProject, createPending, createError, choosingFolder, openFolderPending, openFolderError,
  folderOpen, folderError, toggle, selectThread, handleThreadAction, openHome, openUnconnectedProject, newThread, openNewClient,
  openNewProject, openImport, chooseFolder,
}: {
  t: Copy;
  settingsSection: SettingsSection | null;
  searchInputRef: RefObject<HTMLInputElement | null>;
  filter: Filter;
  setFilter: (filter: Filter) => void;
  clients: StudioClient[];
  projects: StudioProjectSummary[];
  allThreads: StudioThread[];
  archivedThreads: StudioThread[];
  threadsSuccess: boolean;
  now: number;
  selectedThreadId?: string;
  selectedProjectId?: string;
  targetProject?: string;
  createPending: boolean;
  createError: Error | null;
  choosingFolder: boolean;
  openFolderPending: boolean;
  openFolderError: Error | null;
  folderOpen: boolean;
  folderError: boolean;
  toggle: ReactNode;
  selectThread: (thread: StudioThread) => void;
  handleThreadAction: ThreadActionHandler;
  openHome: (projectId: string) => void;
  openUnconnectedProject: (projectId: string) => void;
  newThread: (projectId: string) => void;
  openNewClient: () => void;
  openNewProject: () => void;
  openImport: () => void;
  chooseFolder: () => Promise<void>;
}) {
  // Search state stays local to the sidebar so typing never re-renders the active Project or Rounds tree.
  const [search, setSearch] = useState("");
  const query = search.trim().toLocaleLowerCase();
  const {visible, archived, unconnected} = useMemo(() => {
    const matchesThread = (item: StudioThread) => (filter.kind === "all" || (filter.kind === "client" ? item.clientId === filter.id : item.projectId === filter.id))
      && (!query || `${threadTitle(item.title, t)} ${item.projectName} ${item.clientName}`.toLocaleLowerCase().includes(query));
    return {
      visible: allThreads.filter(matchesThread),
      archived: archivedThreads.filter(matchesThread),
      unconnected: projects.filter(item => !item.sourceId && (filter.kind === "all" || (filter.kind === "client" ? item.clientId === filter.id : item.id === filter.id)) && (!query || item.name.toLocaleLowerCase().includes(query))),
    };
  }, [allThreads, archivedThreads, projects, filter, query, t]);
  const filterLabel = useMemo(
    () => filter.kind === "all" ? t.allProjects : filter.kind === "client" ? clients.find(item => item.id === filter.id)?.name ?? t.allProjects : projects.find(item => item.id === filter.id)?.name ?? t.allProjects,
    [filter, clients, projects, t.allProjects],
  );
  const sourceProjects = useMemo(() => projects.filter(item => item.sourceId), [projects]);
  const projectsByClient = useMemo(() => {
    const grouped = new Map<string, StudioProjectSummary[]>();
    for (const item of projects) {
      const list = grouped.get(item.clientId);
      if (list) list.push(item); else grouped.set(item.clientId, [item]);
    }
    return grouped;
  }, [projects]);

  const newThreadButton = targetProject
    ? <button type="button" className={projectIconButton} aria-label={t.newThread} title={t.newThread} disabled={createPending} onClick={() => newThread(targetProject)}><SquarePenIcon /></button>
    : <DropdownMenu><DropdownMenuTrigger className={projectIconButton} aria-label={t.newThread} title={t.newThread} disabled={!sourceProjects.length || createPending}><SquarePenIcon /></DropdownMenuTrigger><DropdownMenuContent align="end" className="w-64"><div className="px-2 pt-1.5 pb-1 text-xs font-medium text-muted-foreground">{t.newThreadIn}</div>{sourceProjects.map(item => <DropdownMenuItem key={item.id} onClick={() => newThread(item.id)}><ProjectBadge name={item.name} /><span className="flex-1 truncate">{item.name}</span></DropdownMenuItem>)}</DropdownMenuContent></DropdownMenu>;

  return <div className="studio-sidebar flex h-full w-full flex-col px-2.5 pb-2.5 md:w-(--sidebar-w)">
    <div className="studio-titlebar flex shrink-0 items-center gap-1">{toggle}<span className="flex min-w-0 items-center gap-2 px-1 text-sm font-semibold"><ArchMark className="h-3 shrink-0" /><span className="truncate">Arch Studio</span></span></div>
    {settingsSection ? <Suspense fallback={null}><LazySettingsNav section={settingsSection} t={t} /></Suspense> : <>
    <div className="flex items-center gap-0.5 py-1.5">
      <div className="relative min-w-0 flex-1"><SearchIcon className="pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2 text-muted-foreground" /><Input ref={searchInputRef} autoComplete="off" value={search} onChange={event => setSearch(event.target.value)} aria-label={t.search} placeholder={t.search} className="h-8 border-transparent bg-transparent pl-7 text-ui shadow-none hover:bg-foreground/5 focus-visible:bg-background" /></div>
      {newThreadButton}
    </div>
    <div className="flex items-center gap-0.5 pb-1">
      <DropdownMenu><DropdownMenuTrigger aria-label={t.filterProjects} data-active={filter.kind !== "all" || undefined} className="flex h-7.5 min-w-0 flex-1 items-center gap-2 rounded-[7px] pr-2 pl-1.5 text-sm font-medium hover:bg-foreground/7 max-md:h-11">
        {filter.kind === "project" ? <ProjectBadge name={filterLabel} /> : <span aria-hidden="true" className="grid size-4.5 shrink-0 place-items-center rounded-[5px] bg-foreground text-background"><ArchMark className="h-2" /></span>}
        <span className="min-w-0 flex-1 truncate text-left">{filterLabel}</span><ChevronsUpDownIcon className="size-3.5 text-muted-foreground" />
      </DropdownMenuTrigger><DropdownMenuContent align="start" className="max-h-96 w-64 overflow-y-auto">
        <DropdownMenuItem onClick={() => setFilter({kind: "all"})}><span className="flex-1">{t.allProjects}</span>{filter.kind === "all" && <CheckIcon />}</DropdownMenuItem>
        {clients.filter(client => projectsByClient.has(client.id)).map(client => <div key={client.id}>
          <DropdownMenuSeparator />
          <DropdownMenuItem onClick={() => setFilter({kind: "client", id: client.id})} className="text-xs font-medium text-muted-foreground"><span className="flex-1 truncate">{client.name}</span>{filter.kind === "client" && filter.id === client.id && <CheckIcon />}</DropdownMenuItem>
          {(projectsByClient.get(client.id) ?? []).map(item => <DropdownMenuItem key={item.id} onClick={() => {setFilter({kind: "project", id: item.id}); openHome(item.id);}}><ProjectBadge name={item.name} /><span className="flex-1 truncate">{item.name}</span>{filter.kind === "project" && filter.id === item.id && <CheckIcon />}</DropdownMenuItem>)}
        </div>)}
        <DropdownMenuSeparator /><DropdownMenuItem onClick={openNewClient}><PlusIcon />{t.newClient}</DropdownMenuItem>
      </DropdownMenuContent></DropdownMenu>
      <DropdownMenu><DropdownMenuTrigger className={projectIconButton} aria-label={t.addProject} title={t.addProject}><FolderPlusIcon /></DropdownMenuTrigger><DropdownMenuContent align="end" className="w-60">
        <DropdownMenuItem onClick={openNewProject}><PlusIcon />{t.newProject}</DropdownMenuItem>
        <DropdownMenuItem onClick={openImport}><PackageOpenIcon />{t.openProjectFile}</DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem disabled={choosingFolder || openFolderPending} onClick={() => {void chooseFolder();}}><FolderOpenIcon />{t.openProjectFolder}</DropdownMenuItem>
      </DropdownMenuContent></DropdownMenu>
    </div>
    {!folderOpen && (openFolderError ? <StudioFailure className="px-2 py-1 text-xs text-destructive" error={openFolderError} /> : folderError && <p role="alert" className="px-2 py-1 text-xs text-destructive">{t.error}</p>)}
    {createError && <StudioFailure className="px-2 py-1 text-xs text-destructive" error={createError} />}
    <nav className="mt-1 min-h-0 flex-1 overflow-y-auto" aria-label={t.threads}>
      <ThreadList threads={visible} archived={archived} selectedId={selectedThreadId} select={selectThread} act={handleThreadAction} now={now} t={t} />
      {!!unconnected.length && <>
        <div className="mt-3 mb-1 flex items-center gap-2 px-2.5"><span className="text-xs font-medium text-muted-foreground/50">{t.withoutSource}</span><span className="h-px flex-1 bg-border/60" /></div>
        <ul className="flex flex-col gap-px">{unconnected.map(item => <li key={item.id} className="list-none"><button type="button" aria-current={selectedProjectId === item.id ? "page" : undefined} onClick={() => openUnconnectedProject(item.id)} className="flex h-9 w-full items-center gap-2.5 rounded-md px-2.5 text-left text-sm text-muted-foreground/75 hover:bg-foreground/5 aria-[current=page]:bg-foreground/9"><ProjectBadge name={item.name} className="opacity-40 grayscale" /><span className="min-w-0 flex-1 truncate">{item.name}</span></button></li>)}</ul>
      </>}
      {threadsSuccess && !visible.length && !unconnected.length && <p className="px-2.5 py-2 text-xs text-muted-foreground">{allThreads.length ? t.noMatches : t.noProjects}</p>}
    </nav>
    </>}
    <StudioFooter t={t} settingsOpen={!!settingsSection} />
  </div>;
});

function StudioFooter({t, settingsOpen}: {t: Copy; settingsOpen: boolean}) {
  return <div className="flex items-center gap-1 pt-2">
    <button type="button" aria-label={t.settings} title={`${t.settings} (${navigator.platform.startsWith("Mac") ? "⌘," : "Ctrl+,"})`} data-active={settingsOpen || undefined} className={projectIconButton} onClick={() => settingsOpen ? closeSettings() : openSettings()}><SettingsIcon /></button>
    <div className="flex-1" /><DesktopUpdates t={t} />
  </div>;
}

const primaryViews = ["rounds", "preview", "intake", "work", "files"] as const;
const toolSections = ["compare", "outputs", "notes", "source"] as const;
/** Primary project navigation. The header copy shows on wide screens, the panel copy on narrow ones. */
function ProjectViews({view, setSection, hasModel, counts, t, className}: {view: Section; setSection: (section: Section) => void; hasModel: boolean; counts: {work: number; files: number}; t: Copy; className?: string}) {
  const labels = {rounds: t.tabRounds, preview: t.tabModel, intake: t.tabOverview, work: t.intakePieces, files: t.files};
  return <nav aria-label={t.projectViews} className={cn("flex items-center gap-0.5", className)}>{primaryViews.map(value => {
    const count = value === "work" ? counts.work : value === "files" ? counts.files : 0;
    const prefetchModel = value === "preview" && hasModel ? warmViewer : undefined;
    return <button type="button" key={value} data-studio-view={value} aria-current={view === value ? "page" : undefined} disabled={value === "preview" && !hasModel} title={value === "preview" && !hasModel ? t.noModel : undefined} onMouseEnter={prefetchModel} onFocus={prefetchModel} onClick={() => setSection(value)} className="inline-flex h-7 items-center justify-center gap-1.5 rounded-md px-2.5 text-ui font-medium whitespace-nowrap text-muted-foreground outline-none transition-colors duration-150 hover:bg-foreground/7 hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring/50 aria-[current=page]:bg-foreground/11 aria-[current=page]:text-foreground max-lg:h-9 max-lg:flex-1 max-lg:px-1.5">{labels[value]}{!!count && <span aria-hidden="true" className="text-xs tabular-nums text-muted-foreground">{count}</span>}</button>;
  })}</nav>;
}

function ScrollPage({children}: {children: ReactNode}) {
  return <div className="min-h-0 flex-1 overflow-y-auto"><div className="mx-auto grid w-full max-w-3xl content-start gap-8 px-6 py-8 text-ui max-md:px-4 max-md:py-6">{children}</div></div>;
}

const Project = memo(function Project({project, thread, threads, openThread, openHome, starting, openVariant, t, navigation, section, setSection, newThread, showThread}: {project: StudioProjectSummary; thread?: StudioThread; threads: StudioThread[]; openThread: (thread: StudioThread) => void; openHome: () => void; starting: boolean; openVariant: (branch: string) => void; t: Copy; navigation: ReactNode; section: Section; setSection: (section: Section) => void; newThread: (input: {branch?: string; fromCheckpoint?: string; draft?: string}) => void; showThread: (threadId: string, view?: Section) => void}) {
  const queryClient = useQueryClient();
  const {locale} = useStudioLocale();
  const projectBusy = useMemo(() => threads.some(item => item.status === "working" || item.status === "waiting"), [threads]);
  const details = useQuery({
    queryKey: ["studio-project", project.id],
    queryFn: async () => {
      const cached = projectDetailsCache.get(project.id);
      try {
        const response = await projectDetails({
          data: cached ? { projectId: project.id, revision: cached.revision } : { projectId: project.id },
        });
        if (response.unchanged) {
          if (cached && cached.revision === response.revision) return cached.details;
          projectDetailsCache.delete(project.id);
          const fresh = await projectDetails({ data: { projectId: project.id } });
          if (fresh.unchanged) throw new Error("Unexpected unchanged project details");
          cacheProjectDetails(project.id, fresh.revision, fresh.details);
          return fresh.details;
        }
        cacheProjectDetails(project.id, response.revision, response.details);
        return response.details;
      } catch (error) {
        projectDetailsCache.delete(project.id);
        throw error;
      }
    },
    retry: false,
    refetchInterval: query => query.state.status === "error" ? pollBackoff(query.state.fetchFailureCount) : projectBusy ? 3_000 : 10_000,
  });
  const [versionId, setVersionId] = useState<string>();
  const [grantFor, setGrantFor] = useState<(() => void) | null>(null);
  const [exportOpen, setExportOpen] = useState(false);
  const [compared, setCompared] = useState<{base: string; target: string}>();
  const [fileKey, setFileKey] = useState<string>();

  const branches = details.data?.branches ?? emptyBranches;
  // Every tab shows the branch folder the open thread works in.
  const branch = useMemo(
    () => branches.find(item => item.name === thread?.branch) ?? branches.find(item => item.primary),
    [branches, thread?.branch],
  );
  const allVersions = details.data?.versions ?? emptyVersions;
  const client = details.data?.source?.manifest.client.name;
  // A branch shows its own history. Projects from older stores have one primary branch.
  const versions = useMemo(
    () => branch ? branchVersions(allVersions, branch.headId) : allVersions,
    [branch, allVersions],
  );
  const versionById = useMemo(() => new Map(allVersions.map(item => [item.id, item])), [allVersions]);
  const latestVersion = useMemo(() => versions.find(item => item.hasArtifact) ?? versions[0], [versions]);
  const version = (versionId ? versionById.get(versionId) : undefined) ?? latestVersion;
  const source = details.data?.source;
  const intake = details.data?.intake ?? null;
  const intakeError = details.data?.intakeError ?? null;
  const assumptions = source?.manifest.assumptions ?? [];

  // Rounds are the working surface. Without a conversation the project opens on its overview;
  // without a source folder it shows the saved model or the overview.
  const view: Section = section === "preview" && !version?.hasArtifact ? source && thread ? "rounds" : "intake" : section === "rounds" && (!source || !thread) ? version?.hasArtifact && !source ? "preview" : "intake" : section;

  const build = useMutation({
    mutationFn: () => buildVersion({data: {sourceId: source!.manifest.id, projectId: project.id, branch: branch!.name, authorizeSourceExecution: true}}),
    onSuccess: async () => {
      setVersionId(undefined);
      setSection("preview");
      await Promise.all([
        queryClient.invalidateQueries({queryKey: ["studio-project", project.id]}),
        queryClient.invalidateQueries({queryKey: ["studio-rounds", project.id]}),
        queryClient.invalidateQueries({queryKey: ["studio-edits", project.id]}),
        queryClient.invalidateQueries({queryKey: ["studio-threads"]}),
        queryClient.invalidateQueries({queryKey: ["studio-catalog"]}),
      ]);
    },
  });
  const grant = useMutation({mutationFn: () => grantBuilds({data: {projectId: project.id, branch: branch!.name}}), onSuccess: () => {const then = grantFor; setGrantFor(null); then?.();}});
  const revoke = useMutation({mutationFn: () => revokeBuilds({data: {projectId: project.id}})});
  const primary = useMutation({
    mutationFn: () => makePrimary({data: {projectId: project.id, name: branch!.name}}),
    onSuccess: () => Promise.all([
      queryClient.invalidateQueries({queryKey: ["studio-project", project.id]}),
      queryClient.invalidateQueries({queryKey: ["studio-threads"]}),
      queryClient.invalidateQueries({queryKey: ["studio-catalog"]}),
    ]),
  });

  const grantReset = grant.reset;
  const branchName = branch?.name;
  // Execution confirmation is granted once per project and dependency set, then reused by rounds and builds.
  const ensureGrant = useCallback((then: () => void) => {
    if (!branchName) return;
    grantReset();
    void buildGrant({data: {projectId: project.id, branch: branchName}}).then(value => value.granted ? then() : setGrantFor(() => then), () => setGrantFor(() => then));
  }, [branchName, grantReset, project.id]);

  // Hand edits belong to the branch folder; only fetched when opening the 3D Model view.
  const edits = useQuery({
    queryKey: ["studio-edits", project.id, branchName],
    queryFn: () => projectEdits({data: {projectId: project.id, branch: branchName!}}),
    enabled: view === "preview" && !!branchName && !!source,
  });
  // The catalog joins the shared library from `bun run fetch-assets` and the SimReady assets this store imported.
  const library = useQuery({
    queryKey: ["asset-library"],
    queryFn: () => assetLibrary(),
    staleTime: Infinity,
    enabled: view === "preview" && !!branchName && !!source,
  });

  const storeHandEdits = useCallback(async (next: PlanEdits) => {
    try {
      await saveEdits({data: {projectId: project.id, branch: branchName!, edits: next}});
    } catch (error) {
      throw new Error(failureLine(error, locale));
    }
    setVersionId(undefined);
    await Promise.all([
      queryClient.invalidateQueries({queryKey: ["studio-project", project.id]}),
      queryClient.invalidateQueries({queryKey: ["studio-edits", project.id]}),
      queryClient.invalidateQueries({queryKey: ["studio-rounds", project.id]}),
      queryClient.invalidateQueries({queryKey: ["studio-threads"]}),
    ]);
  }, [project.id, branchName, locale, queryClient]);

  const saveHandEdits = useCallback(async (next: PlanEdits) => {
    const granted = await buildGrant({data: {projectId: project.id, branch: branchName!}}).then(value => value.granted, () => false);
    if (granted) return storeHandEdits(next);
    // Saving builds a version, so it waits for the build grant and then goes ahead by itself.
    ensureGrant(() => void storeHandEdits(next));
    throw new Error(t.grantBeforeSaving);
  }, [project.id, branchName, storeHandEdits, ensureGrant, t.grantBeforeSaving]);

  const addAsset = useCallback(async (piece: {key: string}) => {
    const added = await importAsset({data: {key: piece.key}});
    await queryClient.invalidateQueries({queryKey: ["asset-library"]});
    return added;
  }, [queryClient]);

  const searchRemote = useCallback(
    (query: string, signal: AbortSignal) => searchAssets({data: {query}, signal}),
    [],
  );

  // A request about a piece selected in the view starts a round in this conversation, on the agent
  // and model its composer would use. Without a conversation it starts one on this branch.
  const roundAgent = useRoundAgent(project.id, thread?.id ?? "");
  const roundAgentRef = useRef(roundAgent);
  roundAgentRef.current = roundAgent;
  const threadId = thread?.id;
  const askAgent = useCallback(async (request: string) => {
    const currentAgent = roundAgentRef.current;
    const selection = currentAgent.selection;
    if (!selection || !branchName) throw new Error(t.setUpAgents);
    const send = async () => {
      const targetThreadId = threadId ?? (await createThread({data: {projectId: project.id, branch: branchName}})).threadId;
      const data = new FormData();
      data.set("projectId", project.id); data.set("threadId", targetThreadId); data.set("kind", "request"); data.set("request", request);
      data.set("provider", selection.provider); data.set("model", selection.model); data.set("settings", JSON.stringify(currentAgent.resolvedSettings));
      await startRound({data});
      await queryClient.invalidateQueries({queryKey: ["studio-rounds", project.id]});
      await queryClient.invalidateQueries({queryKey: ["studio-threads"]});
      if (!threadId) showThread(targetThreadId);
    };
    const granted = await buildGrant({data: {projectId: project.id, branch: branchName}}).then(value => value.granted, () => false);
    if (granted) return send();
    // The round waits for build permission like any other, then starts by itself.
    ensureGrant(() => void send());
  }, [branchName, project.id, threadId, showThread, ensureGrant, queryClient, t.setUpAgents]);

  const editing = useMemo<ViewerEditing | undefined>(
    () => branch && source && edits.data && version?.id === latestVersion?.id
      ? {saved: edits.data, catalogBase: library.data?.base, pieces: library.data?.pieces, search: searchRemote, add: addAsset, ask: askAgent, save: saveHandEdits}
      : undefined,
    [branch, source, edits.data, version?.id, latestVersion?.id, library.data?.base, library.data?.pieces, searchRemote, addAsset, askAgent, saveHandEdits],
  );

  const showVersion = useCallback((id: string) => {setVersionId(id); setSection("preview");}, [setSection]);
  const reveal = useCallback((file?: string) => {if (branchName) void revealInFolder({data: {projectId: project.id, branch: branchName, ...(file ? {path: file} : {})}});}, [branchName, project.id]);
  const compare = useCallback((base: string, target: string) => {setCompared({base, target}); setSection("compare");}, [setSection]);
  const forkFrom = useCallback((checkpointId: string) => newThread({fromCheckpoint: checkpointId}), [newThread]);

  const {modelIndexById} = useMemo(() => {
    const ordered = [...allVersions].sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
    // Only versions with a built model are numbered. Saved folder states say what happened instead.
    const indexById = new Map<string, number>();
    let n = 0;
    for (const item of ordered) if (item.hasArtifact) indexById.set(item.id, ++n);
    return {modelIndexById: indexById};
  }, [allVersions]);
  const versionLabel = useCallback((item: StudioVersion) => {
    const index = modelIndexById.get(item.id);
    if (index !== undefined) return `${t.version} ${index}`;
    const change = versionChange(item, allVersions, versionById).kind;
    return change === "created" ? t.projectCreated : change === "files" ? t.filesAdded : t.unbuiltChanges;
  }, [modelIndexById, allVersions, versionById, t]);

  const latestThread = useMemo(
    () => [...threads].sort((a, b) => (b.latestRequestAt ?? b.createdAt).localeCompare(a.latestRequestAt ?? a.createdAt))[0],
    [threads],
  );
  // Rounds belongs to a conversation. From the overview it opens the latest one, or starts one.
  const chooseSection = useCallback((value: Section) => {
    if (value === "rounds" && !thread && source) {
      if (latestThread) openThread(latestThread);
      else newThread({});
    } else setSection(value);
  }, [thread, source, latestThread, openThread, newThread, setSection]);

  // File labels come from the plan saved with the selected version, never the live plan.
  // Files follow the newest saved version, which may be a source-only version newer than the last build.
  const filesVersion = versionId ? version : versions[0] ?? version;
  const filesCount = useMemo(
    () => projectFileCount(filesVersion?.intake ?? null, filesVersion?.references ?? emptyReferences),
    [filesVersion?.intake, filesVersion?.references],
  );
  const needsFilesList = view === "intake" || view === "work" || view === "files";
  const files = useMemo(
    () => needsFilesList ? projectFiles(filesVersion?.intake ?? null, filesVersion?.references ?? emptyReferences, t) : {documents: [], others: []},
    [needsFilesList, filesVersion?.intake, filesVersion?.references, t],
  );
  const allFiles = useMemo(() => [...files.documents, ...files.others], [files.documents, files.others]);
  // Name the version only when it is not the latest, which is what people expect to see.
  const filesSource = {versionLabel: versionId && filesVersion ? versionLabel(filesVersion) : undefined, filesError: filesVersion?.intakeError ?? null};
  const openFile = useCallback((key: string) => {setFileKey(key); setSection("files");}, [setSection]);
  const openFilesSection = useCallback(() => setSection("files"), [setSection]);
  const openWorkSection = useCallback(() => setSection("work"), [setSection]);
  const openExport = useCallback(() => setExportOpen(true), []);
  const startBuild = useCallback(() => ensureGrant(() => build.mutate()), [ensureGrant, build.mutate]);
  const runMakePrimary = useCallback(() => primary.mutate(), [primary.mutate]);
  const runRevoke = useCallback(() => revoke.mutate(), [revoke.mutate]);
  const revealFolder = useCallback(() => reveal(), [reveal]);
  const selectCompare = useCallback((base: string, target: string) => setCompared({base, target}), []);
  const openConversation = useCallback((id: string) => showThread(id, "rounds"), [showThread]);
  const startConversation = useCallback((request?: string) => newThread(request ? {draft: request} : {}), [newThread]);

  const views = (className: string) => <ProjectViews view={view} setSection={chooseSection} hasModel={!!version?.hasArtifact} counts={{work: intake?.pieces.length ?? 0, files: filesCount}} t={t} className={className} />;
  const actions = <>
    {views("mr-1 max-lg:hidden")}
    {branch && <ProjectPanel projectId={project.id} projectName={project.name} clientName={client} branch={branch} branches={branches} versions={versions} version={version} following={!versionId} selectVersion={setVersionId} versionLabel={versionLabel} threads={threads} threadId={thread?.id} openThread={openThread} openVariant={openVariant} newVariant={forkFrom} makePrimary={runMakePrimary} reveal={revealFolder} build={startBuild} building={build.isPending} buildError={build.error?.message} compare={compare} openHandoff={openExport} revoke={runRevoke} t={t} />}
    <Button size="sm" variant="outline" className="mx-1 max-md:size-9 max-md:p-0" disabled={!source || !branch || build.isPending} title={build.isError ? t.buildFailed : undefined} onClick={startBuild}><HammerIcon /><span className="max-md:sr-only">{build.isPending ? t.building : t.buildAction}</span></Button>
    <DropdownMenu><DropdownMenuTrigger className={projectIconButton} aria-label={t.projectSections} title={t.projectSections}><MoreHorizontalIcon /></DropdownMenuTrigger><DropdownMenuContent align="end" className="w-60"><DropdownMenuRadioGroup value={section} onValueChange={value => setSection(value as Section)}>{toolSections.map(value => <DropdownMenuRadioItem closeOnClick key={value} value={value} className="studio-choice">{t[value]}</DropdownMenuRadioItem>)}</DropdownMenuRadioGroup><DropdownMenuSeparator /><DropdownMenuItem render={<a href="https://arch.enstate-labs.workers.dev/staff" target="_blank" rel="noreferrer" />}><ArrowUpRightIcon />{t.hosted}</DropdownMenuItem></DropdownMenuContent></DropdownMenu>
  </>;
  const tool = (content: ReactNode) => <ScrollPage><h2 className="text-lg font-medium">{t[view as typeof toolSections[number]]}</h2>{content}</ScrollPage>;
  const loadingFallback = <p role="status" className="m-auto text-ui text-muted-foreground">{t.loading}</p>;
  const content = details.isError ? <Suspense fallback={loadingFallback}><LazyProjectRecovery projectId={project.id} error={details.error} retry={() => {void details.refetch();}} busy={build.isPending || projectBusy} t={t} /></Suspense>
    : view === "preview" && version ? <VersionPreview key={version.id} version={version} editing={editing} editsPending={edits.isLoading || library.isLoading} rebuild={source && branch ? startBuild : undefined} rebuilding={build.isPending} t={t} />
    : view === "rounds" && branch && thread ? <Rounds projectId={project.id} threadId={thread.id} startedAt={thread.createdAt} branch={branch} versions={allVersions} versionLabel={versionLabel} openVersion={showVersion} compare={compare} forkFrom={forkFrom} ensureGrant={ensureGrant} t={t} />
    : view === "compare" ? <Suspense fallback={loadingFallback}><LazyCompare projectId={project.id} versions={versions} base={compared?.base} target={compared?.target} select={selectCompare} versionLabel={versionLabel} t={t} /></Suspense>
    : details.isPending ? loadingFallback
    : view === "intake" ? <ScrollPage><Suspense fallback={<p role="status" className="text-ui text-muted-foreground">{t.loading}</p>}>
      {source ? <LazyProjectHome projectName={project.name} clientName={client} threads={threads} openThread={openThread} startConversation={startConversation} starting={starting} share={openExport} setup={branch && source.manifest.schemaVersion === 2 && <LazyProjectSetup projectId={project.id} projectName={project.name} clientId={project.clientId} manifest={source.manifest} branch={branch} busy={build.isPending || projectBusy} openConversation={openConversation} t={t} />} t={t} /> : <h2 className="sr-only">{t.intake}</h2>}
      {!source && <header className="grid gap-1"><h3 className="text-lg font-medium">{t.connectSource}</h3><p className="text-muted-foreground">{t.noSources}</p></header>}
      <LazySourceSetup projectId={project.id} attached={!!source} confirmationOnly={!!source} t={t} />
      {source && <LazyIntakeOverview intake={intake} error={intakeError} assumptions={assumptions} files={allFiles} {...filesSource} openFile={openFile} openFiles={openFilesSection} openWork={openWorkSection} t={t} />}
    </Suspense></ScrollPage>
    : view === "work" ? <ScrollPage><Suspense fallback={<p role="status" className="text-ui text-muted-foreground">{t.loading}</p>}>{source ? <LazyWorkPlan intake={intake} error={intakeError} assumptions={assumptions} files={allFiles} openFile={openFile} t={t} /> : <p className="text-muted-foreground">{t.noSources}</p>}</Suspense></ScrollPage>
    : view === "files" ? <Suspense fallback={loadingFallback}><LazyProjectFiles documents={files.documents} others={files.others} {...filesSource} selected={fileKey} select={setFileKey} action={source && branch ? <LazyAddFiles projectId={project.id} branch={branch.name} reveal={revealFolder} t={t} /> : undefined} reveal={source && branch ? reveal : undefined} t={t} /></Suspense>
    : view === "source" ? tool(<div className="grid min-w-0 gap-6">{source ? <p className="break-all rounded-lg bg-foreground/4 px-3 py-2 font-mono text-xs text-muted-foreground">{source.directory}</p> : <p className="text-muted-foreground">{t.noSources}</p>}<Suspense fallback={<p role="status" className="text-ui text-muted-foreground">{t.loading}</p>}><LazySourceSetup projectId={project.id} attached={!!source} t={t} /></Suspense></div>)
    : view === "outputs" ? tool(version ? <VersionMedia version={version} t={t} /> : <p className="text-muted-foreground">{t.noVersions}</p>)
    : tool(version ? <Notes key={version.id} projectId={project.id} version={version} notes={details.data?.notes ?? []} t={t} /> : <p className="text-muted-foreground">{t.noVersions}</p>);
  return <><ProjectPage title={thread ? threadTitle(thread.title, t) : project.name} meta={thread ? <button type="button" title={t.openProjectHome} onClick={openHome} className="truncate hover:text-foreground hover:underline">{project.name}{client ? ` · ${client}` : ""}</button> : undefined} navigation={navigation} actions={actions}>{views("shrink-0 border-b px-2 py-1.5 lg:hidden")}{content}</ProjectPage><Dialog open={exportOpen} onOpenChange={setExportOpen}><DialogContent><DialogHeader><DialogTitle>{t.shareProject}</DialogTitle></DialogHeader>{exportOpen && <Suspense fallback={<p role="status" className="py-4 text-ui text-muted-foreground">{t.loading}</p>}><LazyShareProject key={version?.id} projectId={project.id} checkpointId={version?.checkpointId} t={t} /></Suspense>}</DialogContent></Dialog><Dialog open={!!grantFor} onOpenChange={value => {if (!value && !grant.isPending) setGrantFor(null);}}><DialogContent><DialogHeader><DialogTitle>{t.grantTitle}</DialogTitle><DialogDescription>{t.executionConfirmation} {t.grantHint}</DialogDescription></DialogHeader><p className="break-all font-mono text-xs">{branch?.directory}</p>{grant.error && <StudioFailure className="text-destructive" error={grant.error} />}<div className="flex justify-end gap-2"><Button variant="ghost" disabled={grant.isPending} onClick={() => setGrantFor(null)}>{t.cancel}</Button><Button disabled={!branch || grant.isPending} onClick={() => grant.mutate()}>{grant.isPending ? t.loading : t.authorizeBuild}</Button></div></DialogContent></Dialog></>;
});

/** `editsPending` holds the viewer back until it is known whether it opens editable; it reads that once. */
function VersionPreview({version, editing, editsPending, rebuild, rebuilding, t}: {version: StudioVersion; editing?: ViewerEditing; editsPending: boolean; rebuild?: () => void; rebuilding: boolean; t: Copy}) {
  const preview = useQuery({queryKey: ["studio-preview", version.checkpointId], queryFn: () => openVersion({data: {checkpointId: version.checkpointId}}), staleTime: 60_000, retry: false});
  // Built for a viewer this Studio cannot open: the project folder can be built again here.
  const mismatch = preview.isError && preview.error.message === VIEWER_MISMATCH;
  const [ready, setReady] = useState(false);
  const [error, setError] = useState(false);
  const currentViewer = useRef<ViewerInstance | null>(null);
  const onViewer = useCallback((viewer: ViewerInstance | null) => {
    currentViewer.current = viewer;
    setReady(false);
    setError(false);
    if (viewer) void viewer.ready.then(() => {
      if (currentViewer.current === viewer) setReady(true);
    }).catch(() => {
      if (currentViewer.current === viewer) setError(true);
    });
  }, []);
  const surfaceEditing = useMemo(
    () => editing ? {...editing, dropped: preview.data?.handEditsDropped} : undefined,
    [editing, preview.data?.handEditsDropped],
  );
  // Status shows only while the model opens or when it failed; a model on screen speaks for itself.
  const status = (error || !ready) && <p role="status" className="pointer-events-none rounded-lg bg-background/90 px-3 py-2 text-xs shadow-sm">{error ? t.error : t.preparing}</p>;
  return <div data-studio-preview={error ? "error" : ready ? "ready" : "pending"} className="relative size-full min-h-0">{preview.data && !editsPending ? <Suspense fallback={<div className="grid size-full place-items-center p-6"><p role="status" className="text-ui text-muted-foreground">{t.preparing}</p></div>}><LazyViewerSurface planUrl={preview.data.planUrl} assetBase={preview.data.assetBase} artifactId={preview.data.artifactHash} onViewer={onViewer} top={status} editing={surfaceEditing} /></Suspense> : <div className="grid size-full place-items-center p-6"><div className="grid gap-3 text-center text-ui">{preview.isError && !mismatch ? <StudioFailure error={preview.error} /> : <p role={mismatch ? "alert" : "status"}>{mismatch ? t.viewerMismatch : t.preparing}</p>}{mismatch && rebuild ? <Button disabled={rebuilding} onClick={rebuild}>{rebuilding ? t.loading : t.rebuildHere}</Button> : preview.isError && <Button onClick={() => {void preview.refetch();}}>{t.retry}</Button>}</div></div>}</div>;
}

function VersionMedia({version, t}: {version: StudioVersion; t: Copy}) {
  if (!version.outputs.length) return <p className="text-muted-foreground">{t.noOutputs}</p>;
  return <div className="space-y-4">{version.outputs.map(output => <figure key={output.id} className="space-y-2">{output.kind === "still" ? <a href={output.url} target="_blank" rel="noreferrer"><img src={output.url} alt={output.label} loading="lazy" decoding="async" className="w-full rounded-lg border object-contain" /></a> : <video src={output.url} aria-label={output.label} controls muted playsInline preload="metadata" className="w-full rounded-lg border" />}<figcaption>{output.label}<a href={output.url} download target="_blank" rel="noreferrer" className="block text-xs underline">{t.openOutput}</a></figcaption></figure>)}</div>;
}

function Notes({projectId, version, notes, t}: {projectId: string; version: StudioVersion; notes: ReviewNote[]; t: Copy}) {
  const format = useStudioFormat();
  const queryClient = useQueryClient();
  const save = useMutation({mutationFn: (body: string) => saveNote({data: {projectId, checkpointId: version.checkpointId, body}}), onSuccess: () => queryClient.invalidateQueries({queryKey: ["studio-project", projectId]})});
  const form = useForm({
    defaultValues: {body: ""},
    onSubmit: async ({value}) => {
      if (save.isPending) return;
      try {await save.mutateAsync(value.body); form.reset();} catch { /* Mutation error is rendered below. */ }
    },
  });
  const selected = notes.filter(note => note.checkpointId === version.checkpointId);
  return <div className="grid gap-5"><p className="text-xs text-muted-foreground">{t.notesHint}</p><form autoComplete="off" className="grid gap-2" onSubmit={event => {event.preventDefault(); void form.handleSubmit();}}><form.Field name="body">{field => <Field className="gap-2"><FieldLabel htmlFor="studio-comment" className="sr-only">{t.comment}</FieldLabel><Textarea id="studio-comment" name={field.name} value={field.state.value} onBlur={field.handleBlur} onChange={event => field.handleChange(event.target.value)} autoComplete="off" required maxLength={8000} disabled={save.isPending} /></Field>}</form.Field><Button type="submit" disabled={save.isPending}>{save.isPending ? t.loading : t.save}</Button></form>{save.error && <StudioFailure className="text-destructive" error={save.error} />}{!selected.length && <p>{t.noComments}</p>}{selected.map(note => <article key={note.id} className="space-y-2 border-b pb-4"><p className="text-xs text-muted-foreground">{note.author} · {format.date(note.createdAt, {dateStyle: "medium", timeStyle: "short"})}</p><p className="whitespace-pre-wrap">{note.body}</p></article>)}</div>;
}
