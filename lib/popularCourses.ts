import { adminCatalogueEnabled, getPopularCourseIds, type AdminPopularCourses } from "@/services/adminCatalogue";

/**
 * Home page Popular Courses selection.
 *
 * Admin owns the operational order, but the endpoint is optional: store mode,
 * older Admin versions without the endpoint, an unpublished configuration and
 * unusable responses all keep the catalogue's newest-first fallback.
 */

export const HOME_POPULAR_COURSES = 6;

type PopularCandidate = { adminCourseId?: string };

export function fallbackPopularCourses<T>(courses: readonly T[]): T[] {
  return [...courses].reverse().slice(0, HOME_POPULAR_COURSES);
}

export function selectPopularCourses<T extends PopularCandidate>(courses: readonly T[], config: AdminPopularCourses | undefined): T[] {
  if (!config?.published) return fallbackPopularCourses(courses);
  const byAdminId = new Map<string, T>();
  for (const course of courses) {
    if (course.adminCourseId && !byAdminId.has(course.adminCourseId)) byAdminId.set(course.adminCourseId, course);
  }
  const selected: T[] = [];
  const seen = new Set<T>();
  for (const id of config.courseIds) {
    const course = byAdminId.get(id);
    if (!course || seen.has(course)) continue;
    seen.add(course);
    selected.push(course);
    if (selected.length === HOME_POPULAR_COURSES) break;
  }
  return selected.length ? selected : fallbackPopularCourses(courses);
}

/**
 * Resolve the home page's popular courses. A configuration only applies when it
 * matches at least one local published course; otherwise the page keeps its
 * existing reversed catalogue order.
 */
export async function homePopularCourses<T extends PopularCandidate>(courses: readonly T[]): Promise<T[]> {
  if (!courses.length || !adminCatalogueEnabled() || !courses.some(course => course.adminCourseId)) {
    return fallbackPopularCourses(courses);
  }
  try {
    return selectPopularCourses(courses, await getPopularCourseIds());
  } catch {
    // The operational projection is optional; never fail the home page because
    // Admin is older, unreachable, or returned an unusable response.
    return fallbackPopularCourses(courses);
  }
}
