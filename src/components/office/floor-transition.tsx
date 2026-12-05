"use client";

import { motion } from "motion/react";
import { usePathname } from "next/navigation";
import type { ReactNode } from "react";
import { DURATIONS, EASE_OUT } from "@/lib/motion";

/**
 * The main view's walk between rooms. Keyed by path, so entering a room
 * (or coming back to the floor) settles the new view in with a short fade
 * and 6px rise instead of snapping. The call lives above the pages, so
 * remounting this view never disturbs it. Reduced motion drops the rise
 * and keeps the fade (MotionConfig in the root layout).
 */
export function FloorTransition({ children, className }: { children: ReactNode; className?: string }) {
  const pathname = usePathname();
  return (
    <motion.div
      key={pathname}
      initial={{ opacity: 0, y: 6 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: DURATIONS.slow, ease: EASE_OUT }}
      className={className}
    >
      {children}
    </motion.div>
  );
}
