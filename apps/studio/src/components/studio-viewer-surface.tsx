import { ViewerLocaleProvider, ViewerSurface, type ViewerSurfaceProps } from "@arch/viewer-ui";
import { useStudioLocale } from "../lib/locale";

/** Wraps ViewerSurface with its locale provider inside the lazy viewer chunk. */
export default function StudioViewerSurface(props: ViewerSurfaceProps) {
  const {locale} = useStudioLocale();
  return <ViewerLocaleProvider locale={locale}><ViewerSurface {...props} /></ViewerLocaleProvider>;
}
