import { randomUUID } from "node:crypto";
import type { ProductCourse } from "@/contracts/product";

/**
 * Once allocated, a Portal key belongs to one Admin UUID, even after withdrawal.
 * Previously shared keys cannot safely identify the owner of historical grants or
 * progress. Reserve them and give each affected mirror a fresh, deterministic key.
 */
export function mirrorKeys(courses: ProductCourse[], incomingSlugs: string[], reserved: Iterable<string>) {
  const occupied = new Set<string>();
  const duplicate = new Set<string>();
  const sharedAliases = new Set<string>();
  const aliases = new Set<string>();
  for (const slug of incomingSlugs) {
    // On first sync a shared alias has no established owner. Never let response
    // order decide which UUID takes it.
    if (aliases.has(slug)) sharedAliases.add(slug);
    aliases.add(slug);
  }

  for (const course of courses) {
    if (occupied.has(course.id)) duplicate.add(course.id);
    occupied.add(course.id);
    aliases.add(course.slug);
  }
  for (const course of courses) {
    if (course.adminConflictedId) occupied.add(course.adminConflictedId);
  }

  // A previous slug-based rename may already have orphaned persisted records.
  // A later course must not accidentally inherit those keys on its first sync.
  for (const key of reserved) occupied.add(key);

  function allocate(adminId: string, preferred?: string) {
    let key = preferred;
    if (!key || occupied.has(key) || sharedAliases.has(key)) {
      const base = `admin-${adminId}`;
      key = base;
      for (let n = 2; occupied.has(key) || aliases.has(key); n++) key = `${base}-${n}`;
    }
    occupied.add(key);
    return key;
  }

  for (const course of courses) {
    if (course.origin !== "admin" || !course.adminCourseId || !duplicate.has(course.id)) continue;
    course.adminConflictedId = course.id;
    course.id = allocate(course.adminCourseId);
    course.adminAccessRevision = randomUUID();
  }
  return allocate;
}
