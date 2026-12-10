"use client";
import { createContext } from "react";

export const DemoVideoContext = createContext(false);

import type { LessonNode } from "@/contracts/lesson-content";
export const DemoTextContext = createContext<LessonNode[] | null>(null);
