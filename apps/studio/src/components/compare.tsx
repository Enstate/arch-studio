import { StudioFailure } from "./studio-failure";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@arch/ui/components/select";
import { Switch } from "@arch/ui/components/switch";
import { useMountEffect } from "@arch/ui/hooks/use-mount-effect";
import { ViewerLocaleProvider, ViewerSurface, type ViewerInstance } from "@arch/viewer-ui";
import { useQuery } from "@tanstack/react-query";
import { useCallback, useMemo, useRef, useState } from "react";
import { useStudioLocale } from "../lib/locale";
import { compareVersions, openVersion } from "../lib/server";
import { VIEWER_MISMATCH, type StudioVersion } from "../lib/model";
import type { studioText } from "../lib/messages";

type Copy = typeof studioText.en;
type ViewerView = ReturnType<ViewerInstance["getView"]>;
const planParts = ["walls", "openings", "rooms", "furniture", "cameras", "materials"] as const;

function sameView(a: ViewerView | null, b: ViewerView) {
  return !!a
    && a.mode === b.mode
    && a.level === b.level
    && a.designOption === b.designOption
    && Math.abs(a.position[0] - b.position[0]) < 1e-4
    && Math.abs(a.position[1] - b.position[1]) < 1e-4
    && Math.abs(a.position[2] - b.position[2]) < 1e-4
    && Math.abs(a.target[0] - b.target[0]) < 1e-4
    && Math.abs(a.target[1] - b.target[1]) < 1e-4
    && Math.abs(a.target[2] - b.target[2]) < 1e-4;
}

/** Two saved versions side by side: same views, linked cameras, and what changed between them. */
export function Compare({projectId, versions, base, target, select, versionLabel, t}: {projectId: string; versions: StudioVersion[]; base?: string; target?: string; select: (base: string, target: string) => void; versionLabel: (version: StudioVersion) => string; t: Copy}) {
  const {locale} = useStudioLocale();
  const {built, versionById} = useMemo(() => ({
    built: versions.filter(version => version.hasArtifact),
    versionById: new Map(versions.map(version => [version.id, version])),
  }), [versions]);
  const right = (target ? versionById.get(target) : undefined) ?? built[0];
  const left = (base ? versionById.get(base) : undefined) ?? (right?.parentId ? versionById.get(right.parentId) : undefined) ?? built[1];
  const comparison = useQuery({queryKey: ["studio-compare", left?.id, right?.id], enabled: !!left && !!right && left.id !== right.id, queryFn: () => compareVersions({data: {projectId, base: left!.id, target: right!.id}}), staleTime: Infinity});
  const syncRef = useRef<{
    left: ViewerInstance | null;
    right: ViewerInstance | null;
    frame: number | null;
    lastView: ViewerView | null;
    activeUntil: number;
    pointerDown: boolean;
    unsubLeft: (() => void) | null;
    cleanupPointer: (() => void) | null;
  }>({left: null, right: null, frame: null, lastView: null, activeUntil: 0, pointerDown: false, unsubLeft: null, cleanupPointer: null});
  const [linked, setLinked] = useState(true);
  const linkedRef = useRef(linked);

  const clearPointerListeners = useCallback(() => {
    syncRef.current.cleanupPointer?.();
    syncRef.current.cleanupPointer = null;
  }, []);

  const stopSync = useCallback(() => {
    const current = syncRef.current;
    if (current.frame !== null) {
      cancelAnimationFrame(current.frame);
      current.frame = null;
    }
    clearPointerListeners();
    current.pointerDown = false;
  }, [clearPointerListeners]);

  const syncOnce = useCallback(() => {
    const current = syncRef.current;
    if (!linkedRef.current || !current.left || !current.right) return;
    const view = current.left.getView();
    if (!sameView(current.lastView, view)) {
      current.lastView = view;
      current.right.setView(view, {instant: true});
    }
  }, []);

  // Only poll rAF while the user is steering the left camera or while motion/damping settles.
  const wakeSync = useCallback((settleMs = 500) => {
    const current = syncRef.current;
    if (!linkedRef.current || !current.left || !current.right) {
      stopSync();
      return;
    }
    current.activeUntil = Math.max(current.activeUntil, performance.now() + settleMs);
    if (current.frame !== null) return;
    const step = () => {
      const state = syncRef.current;
      if (!linkedRef.current || !state.left || !state.right) {
        state.frame = null;
        return;
      }
      const view = state.left.getView();
      if (!sameView(state.lastView, view)) {
        state.lastView = view;
        state.right.setView(view, {instant: true});
        state.activeUntil = Math.max(state.activeUntil, performance.now() + 500);
      }
      const leaderState = state.left.getState();
      if (state.pointerDown || leaderState.locked || leaderState.tour.status === "playing" || performance.now() < state.activeUntil) {
        state.frame = requestAnimationFrame(step);
      } else {
        state.frame = null;
      }
    };
    current.frame = requestAnimationFrame(step);
  }, [stopSync]);

  useMountEffect(() => () => {
    stopSync();
    syncRef.current.unsubLeft?.();
    syncRef.current.unsubLeft = null;
  });

  const attachLeft = useCallback((viewer: ViewerInstance | null) => {
    const current = syncRef.current;
    current.unsubLeft?.();
    current.unsubLeft = null;
    current.left = viewer;
    current.lastView = null;
    if (!viewer) {stopSync(); return;}
    void viewer.ready.then(() => {
      if (syncRef.current.left !== viewer) return;
      syncOnce();
      syncRef.current.unsubLeft = viewer.subscribe(() => {
        syncOnce();
        wakeSync(1200);
      });
    }, () => undefined);
  }, [stopSync, syncOnce, wakeSync]);

  const attachRight = useCallback((viewer: ViewerInstance | null) => {
    const current = syncRef.current;
    current.right = viewer;
    current.lastView = null;
    if (!viewer) {stopSync(); return;}
    void viewer.ready.then(() => {
      if (syncRef.current.right !== viewer) return;
      syncOnce();
    }, () => undefined);
  }, [stopSync, syncOnce]);

  const onLeftPointerDown = useCallback(() => {
    clearPointerListeners();
    syncRef.current.pointerDown = true;
    wakeSync(500);
    const release = () => {
      clearPointerListeners();
      syncRef.current.pointerDown = false;
      wakeSync(500);
    };
    window.addEventListener("pointerup", release);
    window.addEventListener("pointercancel", release);
    window.addEventListener("blur", release);
    syncRef.current.cleanupPointer = () => {
      window.removeEventListener("pointerup", release);
      window.removeEventListener("pointercancel", release);
      window.removeEventListener("blur", release);
    };
  }, [clearPointerListeners, wakeSync]);
  const onLeftMotion = useCallback(() => wakeSync(500), [wakeSync]);
  const onLeftKey = useCallback(() => wakeSync(600), [wakeSync]);

  const choose = (side: "left" | "right") => (id: unknown) => side === "left" ? select(String(id), right!.id) : select(left?.id ?? String(id), String(id));
  if (built.length < 1 || !right) return <p className="m-auto text-ui text-muted-foreground">{t.compareEmpty}</p>;
  const picker = (side: "left" | "right", value?: StudioVersion) => <Select value={value?.id ?? ""} onValueChange={choose(side)}><SelectTrigger size="sm" aria-label={side === "left" ? t.compareBase : t.compareTarget} className="max-w-64"><SelectValue>{(id: string) => {const version = versionById.get(id); return version ? versionLabel(version) : t.compareBase;}}</SelectValue></SelectTrigger><SelectContent>{versions.map(version => <SelectItem key={version.id} value={version.id} disabled={!version.hasArtifact}>{versionLabel(version)}</SelectItem>)}</SelectContent></Select>;
  const changes = comparison.data;
  // Generated outputs always change with their sources. List what an author changed.
  const authored = changes?.files.filter(file => !file.path.startsWith("outputs/")) ?? [];
  return <ViewerLocaleProvider locale={locale}><div className="flex min-h-0 flex-1 flex-col">
    <div className="flex flex-wrap items-center gap-2 border-b px-3 py-2 text-xs">{picker("left", left)}<span className="text-muted-foreground">→</span>{picker("right", right)}<span className="flex-1" /><span className="flex items-center gap-2 text-muted-foreground"><Switch id="compare-link-cameras" checked={linked} onCheckedChange={value => {linkedRef.current = value; setLinked(value); if (value) {syncRef.current.lastView = null; syncOnce();} else stopSync();}} /><label htmlFor="compare-link-cameras">{t.linkCameras}</label></span></div>
    <div className="grid min-h-0 flex-1 grid-cols-2 gap-px bg-border max-md:grid-cols-1">
      {left ? <ComparePane key={`left:${left.id}`} version={left} onViewer={attachLeft} onPointerDownCapture={onLeftPointerDown} onWheelCapture={onLeftMotion} onKeyDownCapture={onLeftKey} t={t} /> : <p className="m-auto text-xs text-muted-foreground">{t.compareEmpty}</p>}
      <ComparePane key={`right:${right.id}`} version={right} onViewer={attachRight} t={t} />
    </div>
    <div className="max-h-[38%] shrink-0 overflow-y-auto border-t"><div className="mx-auto grid max-w-5xl gap-4 px-6 py-4 text-ui md:grid-cols-2">
      <section className="grid content-start gap-2"><h3 className="text-xs font-medium text-muted-foreground">{t.planChanges}</h3>
        {comparison.isPending && left && left.id !== right.id ? <p className="text-xs text-muted-foreground">{t.loading}</p> : !changes?.plan ? <p className="text-xs text-muted-foreground">{t.noPlanChanges}</p>
          : <dl className="grid gap-1 text-xs">{planParts.filter(part => {const value = changes.plan![part]; return value.added.length || value.removed.length || value.modified.length;}).map(part => {const value = changes.plan![part]; return <div key={part} className="flex gap-2"><dt className="w-20 shrink-0 text-muted-foreground">{t[`plan_${part}`]}</dt><dd className="min-w-0 break-words">{[value.added.length && `${t.added} ${value.added.join(", ")}`, value.removed.length && `${t.removed} ${value.removed.join(", ")}`, value.modified.length && `${t.modified} ${value.modified.join(", ")}`].filter(Boolean).join(" · ")}</dd></div>;})}</dl>}
        {changes?.plan && planParts.every(part => !changes.plan![part].added.length && !changes.plan![part].removed.length && !changes.plan![part].modified.length) && <p className="text-xs text-muted-foreground">{t.noPlanChanges}</p>}
      </section>
      <section className="grid content-start gap-2"><h3 className="text-xs font-medium text-muted-foreground">{t.changedFiles}{changes && ` · ${authored.length}`}</h3>
        <ul className="grid max-h-48 gap-0.5 overflow-y-auto font-mono text-xs">{authored.map(file => <li key={file.path} className="flex gap-2"><span className="w-4 shrink-0 text-muted-foreground">{file.change === "added" ? "+" : file.change === "removed" ? "−" : "~"}</span><span className="truncate">{file.path}</span></li>)}</ul>
      </section>
      {comparison.error && <StudioFailure className="text-xs text-destructive" error={comparison.error} />}
    </div></div>
  </div></ViewerLocaleProvider>;
}

function ComparePane({version, onViewer, onPointerDownCapture, onWheelCapture, onKeyDownCapture, t}: {version: StudioVersion; onViewer: (viewer: ViewerInstance | null) => void; onPointerDownCapture?: () => void; onWheelCapture?: () => void; onKeyDownCapture?: () => void; t: Copy}) {
  const preview = useQuery({queryKey: ["studio-preview", version.checkpointId], queryFn: () => openVersion({data: {checkpointId: version.checkpointId}}), staleTime: 60_000, retry: false});
  return <div className="relative min-h-64 bg-background" onPointerDownCapture={onPointerDownCapture} onWheelCapture={onWheelCapture} onKeyDownCapture={onKeyDownCapture}>{preview.data ? <ViewerSurface planUrl={preview.data.planUrl} assetBase={preview.data.assetBase} artifactId={preview.data.artifactHash} onViewer={onViewer} /> : (preview.isError && preview.error.message !== VIEWER_MISMATCH ? <StudioFailure error={preview.error} className="p-6 text-xs text-muted-foreground" /> : <p role={preview.isError ? "alert" : "status"} className="grid size-full place-items-center p-6 text-xs text-muted-foreground">{preview.isError ? t.viewerMismatch : t.preparing}</p>)}</div>;
}
