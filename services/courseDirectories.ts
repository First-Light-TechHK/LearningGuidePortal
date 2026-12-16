import path from "path";
import { coursesRoot, ensureDir, safeSegment } from "./fileStore";

export function courseDir(courseId: string) {
  return path.join(coursesRoot(), safeSegment(courseId));
}

export function knowledgeDir(courseId: string, knowledgeId: string) {
  return path.join(courseDir(courseId), "knowledge", safeSegment(knowledgeId));
}

export async function ensureKnowledgeDirs(courseId: string, knowledgeId: string) {
  const root = knowledgeDir(courseId, knowledgeId);
  await Promise.all([
    ensureDir(path.join(root, "source_materials", "files")),
    ensureDir(path.join(root, "source_materials", "qa_notes")),
    ensureDir(path.join(root, "llm_draft")),
    ensureDir(path.join(root, "wiki")),
    ensureDir(path.join(root, "releases"))
  ]);
}
