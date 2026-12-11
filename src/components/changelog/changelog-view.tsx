import { parseInline, type ChangelogRelease } from "@/lib/changelog";

/** One line of changelog text, with its **strong**, `code` and links. */
function Inline({ text }: { text: string }) {
  return (
    <>
      {parseInline(text).map((part, index) => {
        if (part.kind === "strong") return <strong key={index} className="font-semibold text-ink">{part.text}</strong>;
        if (part.kind === "code") return <code key={index} className="rounded-xs bg-raised px-1 font-mono text-[0.9em]">{part.text}</code>;
        if (part.kind === "link") {
          return (
            <a key={index} href={part.href} target="_blank" rel="noopener noreferrer" className="text-accent-text underline underline-offset-2">
              {part.text}
            </a>
          );
        }
        return part.text;
      })}
    </>
  );
}

/**
 * The releases, newest first. The one this server runs (`current`) carries a
 * "Running now" mark; newer entries cannot exist in the file it was built with.
 */
export function ChangelogView({ releases, current }: { releases: ChangelogRelease[]; current: string }) {
  if (releases.length === 0) {
    return <p className="text-sm text-ink-2">No release notes came with this build.</p>;
  }
  return (
    <div className="space-y-10">
      {releases.map((release) => (
        <section key={release.version} data-release={release.version} aria-labelledby={`release-${release.version}`} className="space-y-4">
          <header className="flex flex-wrap items-baseline gap-x-3 gap-y-1 border-b border-line pb-2">
            <h2 id={`release-${release.version}`} className="text-base font-semibold tracking-tight text-ink">
              {release.version}
            </h2>
            {release.date ? <time dateTime={release.date} className="annot text-ink-3">{release.date}</time> : null}
            {release.version === current ? (
              <span data-current className="annot annot-caps rounded-xs border border-open px-1.5 text-open">Running now</span>
            ) : null}
          </header>
          {release.sections.map((section, sectionIndex) => (
            <div key={sectionIndex} className="space-y-2">
              {section.title ? <h3 className="annot annot-caps text-ink-3">{section.title}</h3> : null}
              {section.blocks.map((block, blockIndex) =>
                block.kind === "list" ? (
                  <ul key={blockIndex} className="list-disc space-y-1.5 pl-5 text-sm text-ink-2 marker:text-ink-3">
                    {block.items.map((item, itemIndex) => <li key={itemIndex}><Inline text={item} /></li>)}
                  </ul>
                ) : (
                  <p key={blockIndex} className="text-sm text-ink-2"><Inline text={block.text} /></p>
                )
              )}
            </div>
          ))}
        </section>
      ))}
    </div>
  );
}
