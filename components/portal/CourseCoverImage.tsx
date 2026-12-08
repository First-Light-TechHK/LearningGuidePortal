"use client";

import Image from "next/image";
import { useState } from "react";

export function CourseCoverImage({ cover, fallback, title, className }: {
  cover: string | null; fallback: string; title: string; className: string;
}) {
  const [failed, setFailed] = useState(false);
  const primary = !failed && cover;
  return <Image className={`course-thumbnail ${className}`.trim()} src={primary || fallback}
    unoptimized={Boolean(primary)} referrerPolicy="no-referrer" alt={title}
    width={825} height={550} sizes="(max-width: 720px) 100vw, (max-width: 1100px) 50vw, 33vw"
    onError={primary ? () => setFailed(true) : undefined} />;
}
