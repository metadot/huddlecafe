"use client";

import { AnimatePresence, motion, type HTMLMotionProps } from "motion/react";
import { forwardRef, type ReactNode } from "react";
import {
  fadeVariants,
  itemVariants,
  listVariants,
  popVariants,
  riseVariants,
} from "@/lib/motion";

export { AnimatePresence };

type DivProps = HTMLMotionProps<"div">;

/** Fade + settle on mount. For panels and sections appearing in place. */
export const FadeIn = forwardRef<HTMLDivElement, DivProps>(function FadeIn(
  { variants, initial = "hidden", animate = "visible", ...props },
  ref,
) {
  return (
    <motion.div ref={ref} variants={variants ?? fadeVariants} initial={initial} animate={animate} {...props} />
  );
});

/** Overlay-scale entrance. For floating cards owned by React state (not Radix portals). */
export const PopIn = forwardRef<HTMLDivElement, DivProps>(function PopIn(
  { variants, initial = "hidden", animate = "visible", exit = "exit", ...props },
  ref,
) {
  return (
    <motion.div ref={ref} variants={variants ?? popVariants} initial={initial} animate={animate} exit={exit} {...props} />
  );
});

/** A single arriving row (message, knock, toast). */
export const RiseIn = forwardRef<HTMLDivElement, DivProps>(function RiseIn(
  { variants, initial = "hidden", animate = "visible", exit = "exit", ...props },
  ref,
) {
  return (
    <motion.div ref={ref} variants={variants ?? riseVariants} initial={initial} animate={animate} exit={exit} {...props} />
  );
});

/** Stagger container. Cap children or total delay stays honest. */
export function Stagger({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <motion.div className={className} variants={listVariants} initial="hidden" animate="visible">
      {children}
    </motion.div>
  );
}

export const StaggerItem = forwardRef<HTMLDivElement, DivProps>(function StaggerItem(
  { variants, ...props },
  ref,
) {
  return <motion.div ref={ref} variants={variants ?? itemVariants} {...props} />;
});

/** Animated count/badge value: pops when the number changes. */
export function AnimatedBadge({
  value,
  className,
}: {
  value: number | string;
  className?: string;
}) {
  return (
    <AnimatePresence mode="popLayout" initial={false}>
      <motion.span
        key={String(value)}
        className={className}
        initial={{ opacity: 0, scale: 0.7 }}
        animate={{ opacity: 1, scale: 1 }}
        exit={{ opacity: 0, scale: 0.7 }}
        transition={{ type: "spring", stiffness: 500, damping: 28 }}
        style={{ display: "inline-flex" }}
      >
        {value}
      </motion.span>
    </AnimatePresence>
  );
}

export { motion };
