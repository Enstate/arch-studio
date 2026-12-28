import type { ProjectIntakePlan } from "@arch/project";
import type { studioText } from "../lib/messages";
import type { StudioVersion } from "../lib/model";

type Copy = typeof studioText.en;
export type FileKind = "pdf" | "image" | "text" | "other";
type DocumentRole = ProjectIntakePlan["documents"][number]["role"];

/** One viewable entry: an intake document page, or a saved reference outside the plan. */
export type ProjectFile = {
  key: string;
  path: string;
  label: string;
  fileName: string;
  page?: number;
  detail: string;
  role?: DocumentRole;
  duplicateOf?: string;
  kind: FileKind;
  url?: string;
};

const kinds = new Map<string, FileKind>([
  ["pdf", "pdf"], ["png", "image"], ["jpg", "image"], ["jpeg", "image"], ["webp", "image"],
  ["txt", "text"], ["md", "text"], ["json", "text"], ["svg", "text"],
]);

function fileKind(path: string): FileKind {
  return kinds.get(path.slice(path.lastIndexOf(".") + 1).toLowerCase()) ?? "other";
}
function fileName(path: string) {
  return path.slice(path.lastIndexOf("/") + 1);
}

/** Counts viewable entries without building full file objects on tabs that do not show files. */
export function projectFileCount(intake: ProjectIntakePlan | null, references: StudioVersion["references"]) {
  const docs = intake?.documents;
  if (!docs?.length) return references.length;
  const planned = new Set(docs.map(document => document.path));
  let extra = 0;
  for (const reference of references) if (!planned.has(reference.path)) extra++;
  return docs.length + extra;
}

/**
 * Intake documents resolved against one version's saved references, plus the saved files the plan does not mention.
 * Pass the plan saved with that version so a later plan never labels earlier bytes. Duplicates follow the other documents.
 */
export function projectFiles(intake: ProjectIntakePlan | null, references: StudioVersion["references"], t: Copy) {
  const all = intake?.documents ?? [];
  const planned = new Set<string>();
  const pages = new Map<string, number>();
  const labelById = new Map<string, string>();
  const primary: ProjectIntakePlan["documents"] = [];
  const duplicates: ProjectIntakePlan["documents"] = [];
  for (const document of all) {
    planned.add(document.path);
    pages.set(document.path, (pages.get(document.path) ?? 0) + 1);
    if (!labelById.has(document.id)) labelById.set(document.id, document.label);
    if (document.role === "duplicate") duplicates.push(document);
    else primary.push(document);
  }
  const urlByPath = new Map<string, string>();
  for (const reference of references) {
    if (!urlByPath.has(reference.path)) urlByPath.set(reference.path, reference.url);
  }
  const ordered = [...primary, ...duplicates];
  const documents: ProjectFile[] = ordered.map(document => ({
    key: document.id,
    path: document.path,
    label: document.label,
    fileName: fileName(document.path),
    page: document.page,
    detail: [document.level, document.revision, (document.page > 1 || pages.get(document.path)! > 1) && `${t.intakePage} ${document.page}`].filter(Boolean).join(" · "),
    role: document.role,
    duplicateOf: document.duplicateOf ? labelById.get(document.duplicateOf) : undefined,
    kind: fileKind(document.path),
    url: urlByPath.get(document.path),
  }));
  const others: ProjectFile[] = references.filter(reference => !planned.has(reference.path)).map(reference => ({
    key: `reference:${reference.path}`,
    path: reference.path,
    label: reference.label,
    fileName: fileName(reference.path),
    detail: reference.label === fileName(reference.path) ? "" : fileName(reference.path),
    kind: fileKind(reference.path),
    url: reference.url,
  }));
  return { documents, others };
}
