import { cn } from "@/lib/utils";
import { PLACE_WORDS } from "@/lib/place-words";
import { DOOR_LOOK } from "./door-glyph";
import type { DoorState } from "@/lib/doors";

/**
 * A room as a line drawing, from the sign on its door: a Garage has a rolling
 * door and tools, a Library has shelves. It is what stands on a plain wall, in
 * the theme's own colours. A room with a name of its own ("Lobby") gets a
 * window, a plant and that name on the wall.
 *
 * Every drawing shares one floor and leaves the same doorway on the right, so
 * the door reads the same in each. The width is 340, the floor is at 120.
 */
export const DRAWING_WIDTH = 340;
export const DRAWING_HEIGHT = 140;
export const DRAWING_FLOOR = 120;

const box = (x: number, y: number, w: number, h: number) => `M${x} ${y}h${w}v${h}h${-w}z`;
const ring = (x: number, y: number, r: number) => `M${x - r} ${y}a${r} ${r} 0 1 0 ${2 * r} 0a${r} ${r} 0 1 0 ${-2 * r} 0`;
/** Rules at each height, for shelves, slats and lined boards. */
const rules = (x: number, w: number, ...ys: number[]) => ys.map((y) => `M${x} ${y}h${w}`).join("");
/** Upright ticks standing on a line: books, bars, fence posts. */
const ticks = (y: number, h: number, ...xs: number[]) => xs.map((x) => `M${x} ${y}v${-h}`).join("");
const lamp = (x: number, drop: number) => `M${x} 0v${drop}M${x - 13} ${drop + 9}a13 9 0 0 1 26 0z`;
const plant = (x: number) => `M${x - 8} 120l-3-14h22l-3 14zM${x} 106c-12-4-15-12-14-19c9 1 14 8 14 19c0-13 6-21 15-23c1 10-4 20-15 23`;
const table = (x: number, w: number) => `M${x} 90h${w}M${x + 5} 90v30M${x + w - 5} 90v30`;
const stool = (x: number) => `M${x} 102h16M${x + 3} 102l-2 18M${x + 13} 102l2 18`;
const deskLamp = (x: number) => `M${x} 90v-14M${x - 8} 76l4-10h8l4 10z`;
const paneWindow = (x: number, y: number, w: number, h: number) => `${box(x, y, w, h)}M${x + w / 2} ${y}v${h}M${x} ${y + h / 2}h${w}`;
const armchair = (x: number) => `M${x + 7} 104v-18q0-6 6-6h18q6 0 6 6v18M${x} 98q0-5 5-5t5 5v10h24v-10q0-5 5-5t5 5v18h-44zM${x + 4} 116v4M${x + 40} 116v4`;
const books = (x: number, y: number) => `${ticks(y, 13, x + 5, x + 9, x + 13)}M${x + 18} ${y}l5-12`;

/** What each sign puts in the room: `bold` is the furniture, `faint` the detail on it. */
const ROOMS: Record<string, { bold: string; faint: string }> = {
  Office: {
    bold: `${table(24, 96)}${box(52, 62, 38, 22)}M71 84v6${box(216, 44, 58, 76)}${lamp(120, 18)}`,
    faint: `${rules(216, 58, 63, 82, 101)}${books(218, 63)}${books(242, 82)}${books(222, 101)}M60 70h20M60 76h12`,
  },
  Desk: {
    bold: `${table(24, 110)}M48 90l4-18h30l-4 18${deskLamp(112)}${stool(66)}${box(206, 26, 66, 42)}`,
    faint: `M29 100h42M212 34h16v12h-16zM236 32h14v18h-14zM256 38h10v10h-10zM214 54h22v8h-22z`,
  },
  Studio: {
    bold: `M50 62l-14 58M50 62l14 58M50 62v58${box(28, 26, 44, 36)}M206 120v-34h64v34M206 98h64${box(224, 28, 30, 38)}${plant(100)}`,
    faint: `M28 26l44 36M72 26l-44 36M231 58l7-14 6 9 4-5 4 10`,
  },
  Workshop: {
    bold: `${table(22, 100)}M22 96h100M34 90v-10h16v10M42 80v-6h12${box(204, 22, 72, 42)}M212 120l10-30h34l10 30M206 90h66`,
    faint: `M214 30v24M209 30h10M230 30v14M226 44h8v12h-8zM246 30a6 6 0 0 1 0 12v14M262 30l-5 26M262 30l5 26M27 106h90`,
  },
  Lab: {
    bold: `${table(22, 104)}M44 90l-9 0 10-18v-12h6v12l10 18zM80 90v-24h8v24M104 90h-14M98 90v-6l8-16 6 3-8 17${box(206, 30, 68, 4)}${box(206, 58, 68, 4)}${stool(222)}`,
    faint: `M40 82h16M80 76h8M212 30v-12h8v12M228 30v-8h10v8M248 30l-3-12h12l-3 12M214 58v-14h6v14M232 58l-3-10h12l-3 10M254 58v-16h8v16`,
  },
  Garage: {
    bold: `${box(20, 36, 104, 84)}${box(204, 20, 74, 40)}${table(206, 68)}`,
    faint: `${rules(20, 104, 50, 64, 78, 92, 106)}M66 113h12M214 27v22M209 27h10M229 27v11M225 38h8v11h-8zM248 27a5 5 0 0 0 0 10M248 27v22M264 27l-5 22M264 27l5 22`,
  },
  Room: {
    bold: `M24 120v-24q0-6 6-6h4v-14q0-6 6-6h56q6 0 6 6v14h4q6 0 6 6v24zM34 90v12h68v-12${box(48, 22, 38, 30)}M236 120v-56M224 64l5-16h14l5 16zM226 120h20`,
    faint: `M68 72v30M54 46l9-12 7 8 4-4 6 8`,
  },
  Den: {
    bold: `${box(24, 62, 84, 58)}M18 62h96M44 120v-28q22-20 44 0v28${armchair(216)}${box(46, 18, 40, 28)}`,
    faint: `M58 118c-4-10 4-12 6-22c8 8 10 12 8 22M54 118h24M32 72h8M92 72h8M52 40l10-10 8 7 10-6`,
  },
  Nook: {
    bold: `M28 120v-66q0-34 40-34t40 34v66M20 96h96M20 120v-24M116 120v-24M212 120v-12h34v12M216 108v-9h28v9M220 99v-8h20v8${plant(266)}`,
    faint: `M68 20v76M28 60h80M38 96q-2-14 12-14t12 14M212 113h34`,
  },
  Corner: {
    bold: `M120 0v96M120 96l-60 24M120 96l70 24${armchair(28)}M250 120v-68M238 52l5-16h14l5 16zM240 120h20`,
    faint: `M132 26l34 10v30l-34-6zM140 52l8-10 6 8 6-2`,
  },
  Treehouse: {
    bold: `M60 120c6-30 2-60-4-120M92 120c-6-30 0-70 8-120M14 84h112M14 90h112M210 90V38l34-20 34 20v52M206 90h76M218 90v30M270 90v30${box(234, 48, 20, 20)}`,
    faint: `M56 40c-16-2-26-10-30-20M96 46c14-2 22-8 26-18M20 20a8 8 0 0 1 12-6M118 28a8 8 0 0 1 14-2M238 90v30M250 90v30M238 98h12M238 106h12M238 114h12`,
  },
  Hideout: {
    bold: `M22 120l48-76 48 76zM70 44l-6-10M70 44l6-10M56 120l14-40 14 40M208 120v-16h26v16zM240 120v-26h30v26z`,
    faint: `M10 18q60 26 120 0q60 26 150 0M34 27v5M62 31v5M94 28v5M164 27v5M200 30v5M240 27v5M214 112h14M248 104h14`,
  },
  Classroom: {
    bold: `${box(22, 22, 104, 48)}M16 74h116M28 120v-20M60 120v-20M24 100h40M84 120v-20M116 120v-20M80 100h40${ring(244, 72, 14)}M244 86v8M232 94h24M222 94h46v26h-46z${ring(200, 26, 9)}`,
    faint: `M32 36h34M32 46h52M32 56h26M96 58l10-18 10 18zM230 72h28M244 58c-8 8-8 20 0 28c8-8 8-20 0-28M200 20v6h5M222 107h46`,
  },
  Homeroom: {
    bold: `${box(20, 40, 22, 80)}${box(42, 40, 22, 80)}${box(64, 40, 22, 80)}${box(86, 40, 22, 80)}${box(206, 24, 70, 42)}M216 120v-20M264 120v-20M210 100h60${ring(134, 24, 9)}`,
    faint: `${rules(26, 10, 48, 52)}${rules(48, 10, 48, 52)}${rules(70, 10, 48, 52)}${rules(92, 10, 48, 52)}M38 78v6M60 78v6M82 78v6M104 78v6M216 36h34M216 46h48M216 56h24M134 18v6h5`,
  },
  Library: {
    bold: `${box(18, 16, 52, 104)}${box(74, 16, 52, 104)}${box(218, 16, 56, 104)}M202 120l12-96M210 120l12-96`,
    faint: `${rules(18, 52, 37, 58, 79, 100)}${rules(74, 52, 37, 58, 79, 100)}${rules(218, 56, 37, 58, 79, 100)}${books(20, 37)}${books(42, 58)}${books(22, 79)}${books(40, 100)}${books(78, 58)}${books(98, 37)}${books(80, 100)}${books(96, 79)}${books(226, 37)}${books(244, 58)}${books(224, 79)}${books(242, 100)}M204 104h8M206 88h8M208 72h8M210 56h8`,
  },
  "Art Room": {
    bold: `M66 20l-24 100M66 20l24 100M66 20v14M36 90h60${box(42, 34, 48, 52)}${table(210, 62)}M220 90v-12h9v12M236 90v-9h10v9M254 90v-12h9v12${box(214, 20, 26, 30)}${box(248, 26, 24, 20)}`,
    faint: `M48 74c8-18 16-4 22-16s10 2 14-8M222 78l-3-13M226 78l3-15M257 78l-2-14M261 78l4-12M219 42l6-8 6 7 5-3`,
  },
  "Music Room": {
    bold: `${box(22, 58, 86, 62)}M18 58h94M22 92h86v9h-86M240 120v-14M232 120l8-14 8 14M240 106v-26M226 80l4-20h24l4 20zM206 120c-9 0-12-8-8-14c-4-8 4-12 6-12s10 4 6 12c4 6 1 14-4 14M204 94V56M201 56h6v-8h-6z`,
    faint: `${ticks(101, 9, 30, 38, 46, 54, 62, 70, 78, 86, 94)}M46 70h38v14h-38zM234 72h16M234 67h16M130 40v-16l14-4v16M130 40a4 3 0 1 1-4-3M144 36a4 3 0 1 1-4-3M264 34v-12l10 3`,
  },
  Gym: {
    bold: `${box(20, 24, 56, 96)}${box(214, 14, 52, 32)}M228 46h24M230 46l3 14h14l3-14M96 104h48M102 104v16M138 104v16${ring(214, 111, 9)}`,
    faint: `${rules(20, 56, 36, 48, 60, 72, 84, 96, 108)}${box(231, 24, 18, 14)}M236 46l2 14M244 46l-2 14M205 111h18M214 102v18`,
  },
  // The shared rooms a new workspace starts with, by name.
  "Common Room": {
    bold: `M40 92v-14q0-8 8-8h84q8 0 8 8v14M32 116v-24q0-6 6-6t6 6v12h92v-12q0-6 6-6t6 6v24zM40 116v4M140 116v4M178 98h44M184 98v22M216 98v22${plant(256)}${lamp(90, 16)}`,
    faint: `M90 70v34M192 98v-10h12v10M204 90h3q3 0 3 3t-3 3h-3`,
  },
  Theater: {
    bold: `${box(78, 14, 118, 54)}M56 8h162M62 8q4 34-6 62M74 8q4 34-6 62M200 8q-4 34 6 62M212 8q-4 34 6 62${[66, 92, 118, 144, 170, 196].map((x) => `M${x} 120v-15q0-5 10-5t10 5v15`).join("")}`,
    faint: `M131 32v18l14-9z`,
  },
  Focus: {
    bold: `M22 120v-52M102 120v-52M182 120v-52M262 120v-52M22 96h240${[46, 126, 206].map((x) => `${box(x, 78, 32, 18)}${box(x + 8, 106, 16, 14)}`).join("")}`,
    faint: `M22 68h240${[90, 170, 250].map((x) => `M${x} 96v-18l-10-5`).join("")}`,
  },
};

const PLAIN = {
  bold: `${paneWindow(28, 24, 54, 48)}${plant(48)}${lamp(120, 16)}M206 120v-30q0-6 6-6h54q6 0 6 6v30zM206 102h66`,
  faint: `M239 84v18M104 120h26`,
};

/** Whether a sign has a drawing of its own; the rest get the plain room and its name. */
export const hasDrawing = (sign: string) => Object.hasOwn(ROOMS, sign);
/** Every sign in the picker, for the test that none was left without a drawing. */
export const undrawnSigns = () => PLACE_WORDS.filter((word) => !hasDrawing(word));

export function RoomDrawing({ sign, door, className }: {
  /** The word on the door, or a shared room's whole name. */
  sign: string;
  /** Absent for a shared room, which has no door to set: it stands open. */
  door?: DoorState;
  className?: string;
}) {
  const room = hasDrawing(sign) ? ROOMS[sign] : PLAIN;
  const nameWidth = Math.min(150, [...sign].length * 6 + 16);
  return (
    <svg aria-hidden data-room-drawing={hasDrawing(sign) ? sign : "plain"} viewBox={`0 0 ${DRAWING_WIDTH} ${DRAWING_HEIGHT}`} fill="none"
      strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} className={cn("text-ink-3", className)}>
      <path d={room.faint} stroke="currentColor" className="opacity-45" vectorEffect="non-scaling-stroke" />
      <path d={room.bold} stroke="currentColor" vectorEffect="non-scaling-stroke" />
      {/* The floor runs on past both sides, for a wall wider than the drawing that lets it show. */}
      <path d={`M-1000 ${DRAWING_FLOOR}h${DRAWING_WIDTH + 2000}`} stroke="currentColor" vectorEffect="non-scaling-stroke" />
      {hasDrawing(sign) ? null : (
        <>
          <path d={box(170 - nameWidth / 2, 34, nameWidth, 18)} stroke="currentColor" vectorEffect="non-scaling-stroke" />
          <text x={170} y={46.5} textAnchor="middle" fontSize={9} fill="currentColor" textLength={nameWidth === 150 ? 138 : undefined} lengthAdjust="spacingAndGlyphs">{sign}</text>
        </>
      )}
      <g className={door ? DOOR_LOOK[door].tone : "text-ink-3"}>
        <path d={box(290, 58, 34, 62)} stroke="currentColor" vectorEffect="non-scaling-stroke" />
        {/* As on the door glyph, how much of the opening is filled says how open it is. */}
        {door === "ask" ? <path d={box(290, 89, 34, 31)} fill="currentColor" /> : null}
        {door === "closed" ? <path d={box(290, 58, 34, 62)} fill="currentColor" /> : null}
      </g>
    </svg>
  );
}
