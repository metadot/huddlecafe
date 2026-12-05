/**
 * Huddle Cafe motion tokens. One easing, one budget, everywhere.
 *
 * Mode is Operate: motion acknowledges an action, explains a state change,
 * or preserves continuity. It never decorates. The plan aesthetic is
 * rectilinear and hairline-based, so movement is small (4–12px), fast,
 * and settles with confident deceleration — no overshoot on routine UI.
 *
 * CSS mirrors these values in globals.css (`--ease-out`, `--dur-*`).
 */
import type { Transition, Variants } from "motion/react";

/** Confident arrival. The only easing for routine UI. */
export const EASE_OUT = [0.16, 1, 0.3, 1] as const;

export const DURATIONS = {
  /** Press / hover acknowledgment. */
  instant: 0.1,
  /** Routine state change: menus, tooltips, rows. */
  fast: 0.16,
  /** Panel / overlay entrance. */
  base: 0.22,
  /** Layout or view transition. Exit uses `fast`. */
  slow: 0.3,
} as const;

/** Snappy spring for floating surfaces that can be interrupted (mini call, knocks). */
export const SPRING_SNAPPY: Transition = { type: "spring", stiffness: 480, damping: 34, mass: 0.7 };
/** Gentler spring for badges and counts that change value in place. */
export const SPRING_SOFT: Transition = { type: "spring", stiffness: 380, damping: 26 };

export const fadeVariants: Variants = {
  hidden: { opacity: 0 },
  visible: { opacity: 1, transition: { duration: DURATIONS.fast, ease: EASE_OUT } },
  exit: { opacity: 0, transition: { duration: 0.12, ease: "easeIn" } },
};

/** Overlay entrance: fade + 0.96 scale + 4px rise. Exit is faster. */
export const popVariants: Variants = {
  hidden: { opacity: 0, scale: 0.96, y: 4 },
  visible: {
    opacity: 1,
    scale: 1,
    y: 0,
    transition: { duration: DURATIONS.base, ease: EASE_OUT },
  },
  exit: { opacity: 0, scale: 0.97, y: 2, transition: { duration: 0.12, ease: "easeIn" } },
};

/** The most a staggered entrance may delay any row, however long the list. */
export const MAX_STAGGER_DELAY = 0.35;

/** List container: children settle as a list, each with its own capped delay. */
export const listVariants: Variants = {
  hidden: {},
  visible: {},
};

export const itemVariants: Variants = {
  hidden: { opacity: 0, y: 6 },
  visible: (index: number = 0) => ({
    opacity: 1,
    y: 0,
    transition: {
      duration: DURATIONS.base,
      ease: EASE_OUT,
      delay: Math.min(index * 0.035, MAX_STAGGER_DELAY),
    },
  }),
  exit: { opacity: 0, y: -3, transition: { duration: 0.12, ease: "easeIn" } },
};

/** A single row arriving (chat message, knock). Larger travel, still quick. */
export const riseVariants: Variants = {
  hidden: { opacity: 0, y: 8 },
  visible: {
    opacity: 1,
    y: 0,
    transition: { duration: DURATIONS.slow, ease: EASE_OUT },
  },
  exit: { opacity: 0, transition: { duration: 0.12, ease: "easeIn" } },
};
