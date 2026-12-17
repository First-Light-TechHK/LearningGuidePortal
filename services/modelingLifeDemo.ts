import { headers } from "next/headers";
import { modelingLifeCourse } from "@/db/data-migrations/008_upgrade_modeling_life";

export async function modelingLifeDemoEnabled() {
  return isModelingLifeDemoHost((await headers()).get("host") || "");
}

export function isModelingLifeDemoHost(host: string) {
  return /^(?:www\.)?ilovelearningguide\.com(?::443)?$/i.test(host)
    || (process.env.NODE_ENV !== "production" && /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(host));
}

// A request-local copy of the shipped course. Never enters the catalogue store.
export function modelingLifeDemo() {
  const course = modelingLifeCourse("2026-12-10T00:00:00Z");
  const section = course.sections[0];
  const lesson = section.lessons[0];
  for (const point of lesson.contents || []) {
    if (point.id === "modeling-life-l1-video-1") point.startSeconds = 0;
    for (const node of point.nodes) {
      const match = /^modeling-life-l1-exhibit-([12])$/.exec(node.id);
      if (match) {
        node.url = `/courses/modeling-life/lesson1-exhibit-${match[1]}.png`;
        node.thumbnail = node.url;
      }
    }
  }
  return { ...course, id: "modeling-life-demo", slug: "modeling-life-demo", title: "Modeling life (Demo)", titlesByLanguage: undefined,
    cover: "/courses/modeling-life/cover.png", sections: [{ ...section, lessons: [lesson] }] };
}
