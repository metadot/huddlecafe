import * as React from "react";

import { cn } from "@/lib/utils";

const Textarea = React.forwardRef<
  HTMLTextAreaElement,
  React.ComponentProps<"textarea">
>(({ className, ...props }, ref) => {
  return (
    <textarea
      className={cn(
        "flex min-h-[60px] w-full rounded-sm border border-line bg-raised px-3 py-2 text-base text-ink transition-[border-color,background-color] duration-150 placeholder:text-ink-3 hover:border-ink-3/60 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-text focus-visible:border-accent-text disabled:cursor-not-allowed disabled:opacity-50 md:text-sm",
        className
      )}
      ref={ref}
      {...props}
    />
  );
});
Textarea.displayName = "Textarea";

export { Textarea };
