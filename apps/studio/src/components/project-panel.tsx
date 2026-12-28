import { Popover, PopoverContent, PopoverTrigger } from "@arch/ui/components/popover";
import { ChevronDownIcon, LayersIcon } from "lucide-react";
import { Suspense, lazy, memo, useCallback, useState } from "react";
import type { studioText } from "../lib/messages";
import type { ProjectPanelProps } from "./project-panel-content";

type Copy = typeof studioText.en;
export const variantName = (branch: string, t: Copy) => branch === "main" ? t.mainDesign : branch;

const LazyProjectPanelBody = lazy(() => import("./project-panel-content"));

// Laid out like T3 Code's floating thread panel: where you work, the line of work, and
// the other agents on it. Worded for architects rather than developers.
export const ProjectPanel = memo(function ProjectPanel(props: ProjectPanelProps) {
  const {t, branch, version} = props;
  const [open, setOpen] = useState(false);
  const close = useCallback(() => setOpen(false), []);
  // Following latest without any built model says so, instead of naming a saved folder state.
  const versionName = version && (version.hasArtifact || !props.following) ? props.versionLabel(version) : t.noModelYet;
  const label = `${variantName(branch.name, t)} · ${versionName}`;
  return <Popover open={open} onOpenChange={setOpen}>
    <PopoverTrigger render={<button type="button" aria-label={`${t.designLine}: ${label}`} data-studio-branch={branch.name} data-studio-version={version?.id} className="flex h-7 min-w-0 items-center gap-1.5 rounded-md px-2 text-xs font-medium text-muted-foreground outline-none hover:bg-foreground/7 hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring/50 max-md:h-11" />}>
      <LayersIcon className="size-3.5 shrink-0" /><span className="max-w-56 truncate">{props.following && version?.hasArtifact && <>{t.followLatest} · </>}{label}</span><ChevronDownIcon className="size-3.5 shrink-0" />
    </PopoverTrigger>
    <PopoverContent align="end" className="w-80 gap-0 rounded-2xl p-0">
      {open && <Suspense fallback={<p role="status" className="px-4 py-3 text-xs text-muted-foreground">{t.loading}</p>}><LazyProjectPanelBody {...props} close={close} /></Suspense>}
    </PopoverContent>
  </Popover>;
});
