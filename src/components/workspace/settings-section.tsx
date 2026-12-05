import type { ReactNode } from "react";

/**
 * One block of settings.
 *
 * A heading, a line of explanation, a hairline, and the controls. Not a card: these
 * pages were a stack of bordered boxes on a bordered box, which the detector flagged
 * as nested cards and which gives every section the same weight whatever it does.
 * `tone="danger"` is the one exception that keeps an edge, because the thing inside
 * it is irreversible.
 */
export function SettingsSection({
  id,
  title,
  description,
  tone = "plain",
  children,
}: {
  /** An anchor (`/admin#calls`); the section then stops below the page's sticky header. */
  id?: string;
  title: string;
  description?: ReactNode;
  tone?: "plain" | "danger";
  children: ReactNode;
}) {
  return (
    <section
      id={id}
      className={[
        tone === "danger" ? "rounded-sm border border-shut p-4 sm:p-5" : "",
        id ? "scroll-mt-6" : "",
      ].filter(Boolean).join(" ")}
    >
      <h2
        className={`text-base font-semibold tracking-tight ${
          tone === "danger" ? "text-shut" : "text-ink"
        }`}
      >
        {title}
      </h2>
      {description && <p className="mt-1 text-sm text-ink-2">{description}</p>}
      <div className={tone === "danger" ? "mt-4" : "mt-4 border-t border-line pt-4"}>
        {children}
      </div>
    </section>
  );
}
