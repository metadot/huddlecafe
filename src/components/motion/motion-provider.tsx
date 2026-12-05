"use client";

import { MotionConfig } from "motion/react";
import type { ReactNode } from "react";

/**
 * App-wide motion policy. `reducedMotion="user"` makes every Motion
 * component drop transform/layout animation when the OS asks for it,
 * while keeping opacity feedback. CSS animations follow the same
 * preference via the media query in globals.css.
 */
export function MotionProvider({ children }: { children: ReactNode }) {
  return <MotionConfig reducedMotion="user">{children}</MotionConfig>;
}
