import { CourseCoverImage } from "./CourseCoverImage";

export function courseImageFor(slug: string) {
  const value = slug.toLowerCase();
  if (value.includes("epicure") || value.includes("poetry") || value.includes("literature") || value.includes("history")) return "/portal/course-book.jpg";
  return "/portal/course-study.jpg";
}

export function CourseThumbnail({ slug, title, src, className = "" }: { slug: string; title: string; src?: string | null; className?: string }) {
  const cover = src && !/[\\\s]/.test(src) && (/^\/(?!\/)/.test(src) || /^https:\/\//.test(src)) ? src : null;
  // Course media authorisation must run for the browser, not the public image cache.
  return <CourseCoverImage key={cover} cover={cover} fallback={courseImageFor(slug)} title={title} className={className} />;
}
