import { boundedMediaTask } from "./mediaDeadline";
import { signCourseMediaUrl } from "@/services/persistence/s3";

const publicCoverFallback = "/portal/course-study.jpg";

// Course covers are optional display media. Keep signing failures local to
// this image, while leaving the underlying media and access checks unchanged.
export async function signCourseCover(src: string, fallback = publicCoverFallback): Promise<string> {
  if (!src) return src;
  try {
    return await boundedMediaTask(() => signCourseMediaUrl(src), 1000, undefined, undefined, true);
  } catch {
    return fallback;
  }
}
