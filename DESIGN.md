---
# gstack: design-md-format=spec
name: Huddle Cafe
mode: multi-theme
default_theme: tokyo-night
colors:
  canvas: "#16161e"
  surface: "#1a1b26"
  raised: "#292e42"
  raised-hover: "#242839"
  line: "#2f344d"
  ink: "#c0caf5"
  ink-2: "#a9b1d6"
  ink-3: "#8e94b6"
  accent: "#4260ae"
  accent-hover: "#4968ba"
  accent-ink: "#ffffff"
  accent-text: "#7aa2f7"
  open: "#9ece6a"
  ask: "#e0af68"
  shut: "#f7768e"
  alert: "#f7768e"
typography:
  font-sans: Geist
  font-mono: Geist Mono
  micro: 11px
  xs: 12px
  sm: 13px
  base: 15px
  lg: 19px
  xl: 24px
  2xl: 30px
rounded:
  xs: 2px
  sm: 2px
  md: 2px
  lg: 3px
  xl: 3px
  2xl: 4px
---

# Huddle Cafe design system

The token values in the front matter are the **default theme** (Tokyo Night). Every one of
them is swappable: an admin picks the workspace's palette in settings. What is *not*
swappable is everything below the colour section, which is where Huddle Cafe's own look lives.

## The idea

Huddle Cafe is an office you can see into. `src/lib/doors.ts` has had the real model for a
while: a door is open, ajar or shut, a knock lapses after ten minutes, and closing a door
beats an earlier accepted knock because it is the later and stronger signal. That model is
the product. The interface used to render it as a tinted icon inside a rounded card, which
is why the app looked like every other app.

So the rule is: **draw the building.** Rooms are cells on a plan, walls are hairlines,
doors are door symbols, and the annotations are set in mono the way labels on a drawing are.

One caveat learned the hard way: a drawing that works on a plan does not automatically work
at 18px. The door glyph was first drawn in plan view, with the three states separated by the
angle of the leaf. It was unreadable in the room list. The states are separated by how much
of the opening is filled now, because fill is a difference the eye resolves at any size and
in greyscale. Pick the channel for the size it ships at.

## Colour: the fourteen-token contract

A theme is sixteen custom properties and nothing else. If a component needs a colour that
is not on this list, the component is wrong, not the list.

| token | what it is |
|---|---|
| `--canvas` | the page ground |
| `--surface` | rail, panels, anything sitting on the ground |
| `--raised` | inputs, the layer above a panel |
| `--raised-hover` | `--raised` on hover; a real value, not a mix |
| `--line` | hairlines; the only way surfaces separate |
| `--ink` | primary text |
| `--ink-2` | secondary text |
| `--ink-3` | mono annotation, counts, labels |
| `--accent` | the one fill: primary buttons, the current workspace |
| `--accent-hover` | that fill on hover; a real value, never the accent at an opacity |
| `--accent-ink` | text **on** `--accent`; light or dark, whichever passes |
| `--accent-text` | the accent **as** text, icon, focus ring or border |
| `--open` | door open, someone speaking, available |
| `--ask` | door ajar, knock first |
| `--shut` | door shut, do not disturb |
| `--alert` | destructive actions |

### Why the accent is three tokens

One is impossible. Any value light enough to read as text on a dark canvas is too light to
carry white text, and the reverse. There is a measurable dead band in the middle: `#3171eb`
scores 4.48:1 for white on it and 3.88:1 as text on the surface, failing both. The old
`--dp-brand: #7c5cff` sat squarely in it at 4.35:1 and 3.99:1, which is why purple buttons
and purple labels were unreadable everywhere at once.

So the fill and the text are separate tokens, and `--accent-ink` may be dark. Nord is the
case that proves it: its canvas is light enough that no blue fill both carries white text
and separates from the background, so Nord uses a pale `#81a1c1` fill with `nord0` text.

### The thirty-nine checks

`scripts/check-themes.mjs` reads the shipped CSS in `src/styles/themes/` and enforces these.
It runs in `pnpm test`. A theme that fails does not ship.

It reads the CSS rather than the palettes it was generated from on purpose: the generator
and the checker are independent statements of the same contract, so a bug in the solver
cannot vouch for itself. Independence cuts both ways, though — a hand-edited value that
still happens to be legal passes the checker while no longer matching its source, so
`tests/theme-generator.test.mjs` compares every generated file against what the generator
would write, and asserts the solver's own floors cover the pairs the checker enforces.

Its companion, `scripts/check-shape.mjs`, enforces the rest of this document against the
components: no arbitrary radius, no bare `rounded`, no raw palette class, no icon in a
tinted circle. Both run in `pnpm test`. A line that genuinely needs an exception says
`design-allow` next to the reason.

Each one is here because something shipped broken without it.

| check | floor |
|---|---|
| `ink`, `ink-2`, `ink-3` on `canvas` | 4.5:1 |
| `ink` on `surface` | 4.5:1 |
| `ink-2` on `surface`, `ink-3` on `surface` | 4.5:1 |
| `accent-ink` on `accent` | 4.5:1 |
| `accent` vs `canvas` (UI boundary) | 3.0:1 |
| `accent-text` on `canvas`, on `surface` | 4.5:1 |
| `open`, `ask`, `shut` on `surface` | 4.5:1 |
| `line` vs `surface` | 1.2:1 |
| `open`, `ask`, `shut` on `canvas` | 4.5:1 |
| `ink` on `raised` | 5.1:1 |
| `ink-2`, `ink-3` on `raised` | 4.5:1 |
| `ink` on the worst avatar tile | 4.5:1 |
| `ink`, `ink-2`, `ink-3` on `raised-hover` | 4.5:1 |
| every hue on `raised` and on `raised-hover` | 4.5:1 |
| `raised-hover` vs `raised` (perceptible) | 1.08:1 |
| the `:root` fallback matches the default theme exactly | — |
| `alert` on `surface`, on `canvas` | 4.5:1 |
| `accent-ink` on `accent-hover` | 4.5:1 |
| `accent-hover` vs `accent` (perceptible) | 1.12:1 |

Writing the checker before picking colours caught seven failures in the canonical palettes.
Worth knowing for anyone adding a theme: the published yellows in the light palettes
(Catppuccin Latte, Everforest Light, Rosé Pine Dawn) are decorative and cannot carry text
on their own surfaces, so `ask` is darkened in all three.

### Adding a theme

The full workflow, including retiring one and what to do when the generator refuses, is in
[docs/THEMES.md](docs/THEMES.md). In short:

`src/styles/themes/*.css` and `src/lib/themes.ts` are generated. Do not edit them.

1. Add the published palette to `RAW` in `scripts/theme-palettes.mjs`, as the project
   that made it states it. Values that cannot meet the contract are not your problem
   here: `scripts/solve-themes.mjs` walks each failing one along its own hue until it
   passes, which is why the shipping themes still look like themselves.
2. Import `../styles/themes/<id>.css` in `src/app/globals.css`. This is the one manual
   step; the checker enforces that the CSS files, the imports and the manifest agree, so
   forgetting it fails rather than shipping a theme nobody can select.
3. Run `make themes`, which regenerates and then enforces the contract on what it wrote.
   The emitter refuses to write a palette it could not solve, naming the theme and token.

To retire one, delete it from `RAW` and run `make themes`: the generated CSS is removed
for you, and the command tells you which `@import` to drop. The checker fails until you
do, so a theme nobody can select cannot ship.

Changing the default theme is the same edit. The `:root:not([data-theme])` fallback in
`globals.css` is the default palette repeated, for pages that never resolve a theme, and
`make themes` regenerates it from whichever theme `DEFAULT_ID` names.

A seed is only a starting point. Seven of the twelve canonical palettes failed on first
reading, and the solver moved fifty-one values in all; `make themes` prints every one.

Shipping set, all passing 12/12: Tokyo Night, Catppuccin Mocha, Gruvbox Dark, Nord,
Everforest Dark, Rosé Pine, Tokyo Day, Catppuccin Latte, Gruvbox Light, Nord Snow Storm,
Everforest Light, Rosé Pine Dawn.

## Shape

Rooms and doors are rectilinear, so Huddle Cafe is too.

- **Radius 2px** for nearly everything; 3px for panels, 4px at the largest.
- **Never a bare `rounded`.** Tailwind's unsuffixed `rounded` is its own `0.25rem` and
  ignores the `--radius-*` scale, so it renders 4px beside everything else's 2px. Always
  name a step: `rounded-xs` / `rounded-sm` / `rounded-panel` / `rounded-row`.
- **A hue reads on any surface, but never on a tint and never on `--line`.** The hues are
  solved against `--canvas`, `--surface`, `--raised` and `--raised-hover`, so a status
  label is safe wherever a row puts it. `--line` is the exception and always will be: a
  hairline has to sit close to the surface to read as a rule, which is exactly what stops
  it carrying text, so nothing may hover onto it.
- **Never fade text with `color-mix(… transparent)`.** It composites the text toward
  whatever is behind it, so a pair the checker blessed stops holding. The own-bubble
  visited link sat at 3.35:1 that way and `::selection` at 2.27:1; both use solid,
  measured pairs now. Where a state needs to be told apart and the colour has no
  headroom, use a channel that costs no contrast: visited links are dotted, not dimmer.
- **A hover changes the surface.** Resting on `--raised` and hovering to `--raised` is a
  no-op; step to `--raised-hover`. This counts the ground a transparent control inherits
  from its parent, not only one it sets itself: twelve controls were flat that way.
  `check-shape.mjs` catches the ones an element declares on itself, across every branch of
  a `cn(...)`, and that is what `pnpm test` enforces. A ground inherited from a parent is
  not knowable from JSX; `scripts/check-hover.mjs` exports a probe for measuring those
  against a running page during review, and is not automated.
- **A tint of a signal colour is not a surface.** `bg-accent/15`, `bg-open/15`,
  `bg-shut/10` and friends measured 3.18-4.18:1 under that hue's own text at every
  opacity tried, and even `--ink` fell to 4.27:1 on a 15% tint over some grounds. Use
  `--raised` and let the border or the text carry the hue.
- **A hover never uses an opacity on a solid fill.** `bg-accent/85` composites the accent
  toward whatever is behind the button, which on a light theme lightens it until the white
  label fails: measured 1.32:1 in Tokyo Day. Use `--accent-hover`, which every theme
  declares and the checker measures.
- **Never an arbitrary radius.** `rounded-[10px]` and friends are how the scale rotted the
  first time; 24 of them had survived into this system before being mapped back onto it.
- **Avatars are square**, at the same 2px as everything else. A face is not round; avatars
  are circles in most products out of convention, and in this language the circle was the
  only shape that did not belong to the system.
- **A circle is reserved for a status light and a spinner.** That is the whole list: the
  presence dot, which is round the way an indicator lamp is round, and a rotating loader,
  which is round because it turns. Not avatars, not count badges, not pills, not floating
  buttons, and never an icon sitting in a tinted circle above a heading.
- **Hairlines, not shadows.** Surfaces separate with `--line`. `--shadow-panel` and
  `--shadow-pop` remain for the surfaces that genuinely float over content (the chat
  sheet, popovers, and the room's toolbar with the notices under it) and nowhere else.
- **Rooms stand apart.** Each room on the floor is its own panel — a `--surface` fill
  with a full `--line` border at the panel radius, canvas showing between rooms — so
  the floor reads as a set of rooms, not one ruled sheet. Depth is the surface step
  (canvas → surface → raised on hover), never a shadow. (The picker's word grid still
  shares walls; it is a table of words, not a floor.)
- **A room's card takes the colour of its wallpaper.** The picture stands on top and the
  card below it is tinted from it, as a music player is from a record's sleeve. The picture
  gives a hue and a strength and nothing else: `.mood` (`src/styles/room-mood.css`) fixes
  how light every token is, so text stays readable on any picture, and
  `tests/mood-contrast.test.mjs` checks every hue in both modes. Doors keep their own
  colours, because those mean something. This is the one place a surface may be tinted;
  a plain wall keeps the theme's own. No words lie on the picture without a ground, and
  when a neighbour makes a card taller the picture takes the extra height. An absent
  person's room has its lights off: the picture dims and the tint fades.
- **State marks the wall, not the fill.** The room you are in gets
  `shadow-[inset_2px_0_0_var(--accent)]`. Nothing moves and nothing is recoloured.

## Type

A 1.25 scale, so adjacent steps are distinguishable. The old app ran `h1` at 24px and 18px,
`h2` at 13, 15 and 16px and `h3` at 11 and 15px, which the detector reported as a flat
hierarchy with a largest adjacent step of 1.14:1.

| token | size | use |
|---|---|---|
| `--text-micro` | 11px | annotation, always mono |
| `--text-xs` | 12px | captions |
| `--text-sm` | 13px | secondary UI |
| `--text-base` | 15px | body, room names |
| `--text-lg` | 19px | page titles |
| `--text-xl` | 24px | the floor heading |
| `--text-2xl` | 30px | reserved |

**Two voices.** Geist for names and prose. Geist Mono for annotation: counts, door states,
timestamps, section labels, breadcrumbs. The `.annot` and `.annot-caps` helpers in
`globals.css` carry the mono voice with its tracking and tabular numerals; use them rather
than restating the three properties.

`text-wrap: balance` is applied globally to `h1`–`h4`, not per call site.

## Writing

- Name the outcome a click buys. "Email me a sign-in link", not "Submit". "Go to your
  workspaces", not "Go to Home".
- An error says what happened and what to do next. "This invite has expired" plus the
  reason beats "Invalid Invite".
- Say the limit before it bites: links last fifteen minutes and work once.
- Status is carried by a coloured rule beside the text as well as by the words, so it is
  not colour alone.
- Ellipsis is `…`, not three dots. Apostrophe is `’`, not `'` — including the one
  `possessive()` puts in every office title, which is the largest text in the app.
  No "Welcome to" anything.

## What not to do

These are the patterns this system exists to keep out, each one found in the design audit of
2026-11-01.

- **No gradient washes.** Four signed-out pages shared one `from-slate-900 via-purple-900`
  diagonal. It is the most recognizable generated-interface pattern there is.
- **No icon in a tinted circle** as section decoration. Eight of them said nothing the
  heading had not already said.
- **No colour override on a Button from a call site.** Variants name a background and a
  foreground together. Overriding `bg-*` alone is how near-black text landed on purple at
  3.2:1, and 2.5:1 on hover.
- **No card stacks.** Settings sections are a heading, a rule and controls. A card is for
  when the card *is* the interaction.
- **No raw Tailwind palette classes.** No `slate-*`, `purple-*`, `red-*`. The contract or
  nothing; a raw colour cannot follow a theme.
- **No status hue on a person.** Avatars mix a hue into `--raised` and stay clear of
  `open`/`ask`/`shut`, so nobody renders in the colour that means "do not disturb".
- **No fixed side column at phone widths.** The settings nav used to hold 224px of a 375px
  screen and leave the content 103px.
