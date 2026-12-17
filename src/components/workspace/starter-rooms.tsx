import { officeTitle } from "@/lib/place-words";

/** The two rooms createWorkspace makes, in the order they appear on the floor. */
export function StarterRooms({ ownerId, name }: { ownerId: string; name: string }) {
  return (
    <section aria-labelledby="starter-rooms">
      <h2 id="starter-rooms" className="annot annot-caps text-ink-3">Your first two rooms</h2>
      <svg aria-hidden viewBox="0 0 420 172" className="my-4 w-full text-ink-3" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round">
        {/* Exterior walls, shared wall and windows */}
        <path className="fill-surface" stroke="none" d="M3 3H417V169H3Z" />
        <g strokeWidth="4">
          <path d="M138 169H3V3H55M148 3H260M353 3H417V169H282M246 169H174M210 3V169" />
        </g>
        <path d="M55 1H148V5H55ZM260 1H353V5H260Z" />
        <g className="text-open">
          <path strokeWidth="3" d="M174 169V133M246 169V133" />
          <path strokeDasharray="3 3" d="M138 169A36 36 0 0 1 174 133M246 133A36 36 0 0 1 282 169" />
        </g>
        {/* Desk, monitor, keyboard and chair */}
        <g className="fill-raised">
          <rect x="42" y="29" width="118" height="48" rx="2" />
          <rect x="76" y="38" width="50" height="5" rx="1" className="stroke-accent-text" />
          <path d="M101 43V50M93 50H109M85 58H117V69H85Z" />
          <rect x="124" y="58" width="7" height="11" rx="3" />
          <rect x="85" y="86" width="32" height="31" rx="6" />
          <path d="M80 92V110M122 92V110M84 117Q101 125 118 117" strokeWidth="3" />
        </g>
        {/* Meeting table with six seats */}
        <g className="fill-raised">
          {[277, 327].map((x) => (
            <g key={x} transform={`translate(${x} 0)`}>
              <rect y="27" width="26" height="26" rx="5" />
              <rect y="110" width="26" height="26" rx="5" />
              <path d="M2 23H24M2 140H24" strokeWidth="3" />
            </g>
          ))}
          <rect x="236" y="69" width="26" height="26" rx="5" />
          <rect x="368" y="69" width="26" height="26" rx="5" />
          <path d="M232 71V93M398 71V93" strokeWidth="3" />
          <rect x="259" y="50" width="112" height="63" rx="29" className="stroke-accent-text" />
          <path d="M306 82H324" strokeLinecap="round" />
        </g>
        {/* Plants in opposite corners */}
        {["translate(29 142)", "translate(391 29)"].map((position) => (
          <g key={position} transform={position} className="stroke-open fill-surface">
            {[0, 72, 144, 216, 288].map((angle) => (
              <path key={angle} transform={`rotate(${angle})`} d="M0 0Q-10 -8 0 -16Q10 -8 0 0Z" />
            ))}
          </g>
        ))}
      </svg>
      <dl className="grid grid-cols-2 gap-5 text-sm leading-5 text-ink-2">
        <div>
          <dt className="mb-1 text-base font-semibold text-ink [overflow-wrap:anywhere]">{officeTitle({ ownerId, name })}</dt>
          <dd>Leave your door open, ask people to knock, or shut it to focus.</dd>
        </div>
        <div>
          <dt className="mb-1 text-base font-semibold text-ink">Common Room</dt>
          <dd>Anyone on your team can drop in and talk. No meeting link needed.</dd>
        </div>
      </dl>
    </section>
  );
}
