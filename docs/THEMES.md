# Themes

There are twelve themes — six dark, six light. A workspace admin picks one as the
workspace's default, and every member can pick their own in **Your settings → Appearance** (the cog in the bottom-left user bar);
a member's choice wins for that member in that workspace, and **Use workspace default**
clears it back to following the workspace. The palettes are seeded from the terminal
canon (Tokyo Night, Gruvbox, Nord, Catppuccin, Everforest, Rosé Pine), because those are
palettes people already read code in all day rather than colour schemes invented for a
marketing page.

This document is the operational side: how to add one, what is generated, and what to do
when the generator says no. The contract itself — which token means what, and why
`--accent` had to become three tokens — is in [DESIGN.md](../DESIGN.md).

## Adding a theme

Two edits and one command.

**1. Add the palette** to `RAW` in `scripts/theme-palettes.mjs`. Fourteen colours, plus a
label and a mode. These are the values the upstream project publishes, copied as stated:

```js
'rose-pine-moon': {label:'Rosé Pine Moon', mode:'dark',
  canvas:'#232136', surface:'#2a273f', raised:'#393552', line:'#44415a',
  ink:'#e0def4', ink2:'#908caa', ink3:'#6e6a86',
  accent:'#3e8fb0', accentInk:'#ffffff', accentText:'#9ccfd8',
  open:'#3e8fb0', ask:'#f6c177', shut:'#eb6f92', alert:'#eb6f92'},
```

Do not pre-correct anything for contrast. That is the solver's job, and a hand-tuned seed
fights it: the solver starts from the seed and stops at the first value that passes, so a
seed already nudged toward legibility just moves the result further from the published
palette than it needed to go.

There is no `raisedHover` or `accentHover` here. Both are derived — see below.

**2. Import the CSS** in `src/app/globals.css`, alongside the other twelve:

```css
@import "../styles/themes/rose-pine-moon.css";
```

This is the only manual step. The file does not exist yet; step 3 writes it. Position
within the import block does not matter, but the whole block must stay above
`@theme inline`.

**3. Generate.**

```bash
make themes
```

That solves the palette, writes the CSS and the manifest, regenerates the `:root`
fallback, and then runs the checker against what it just wrote. The theme appears in the
admin picker immediately — the picker reads `THEMES` and paints each swatch with the
theme's own tokens, so there is nothing to register by hand.

## What the solver does

A published terminal palette is chosen to colour syntax on one background. This app asks
the same value to carry small text on four grounds: the canvas, a surface, a raised
surface, and that raised surface's hover state. Plenty of published values cannot.

So `scripts/solve-themes.mjs` walks every failing value along its own hue — holding hue
and saturation, moving lightness only, nearest passing value first. That is what keeps
Gruvbox looking like Gruvbox while making it readable. Expect it to move a lot: across the
twelve shipping themes it moves **50 values in 11 of them**, and it prints every one.

Two tokens are derived rather than seeded, because a published palette has no opinion
about them:

- **`raisedHover`** is a real value, not `--raised` with ink mixed in. Mixing ink into a
  ground moves it toward the text; `--ink-3` fell to 3.70:1 on the hover row and still
  failed at a 4% mix. Mixing the canvas in instead keeps contrast but is invisible on
  themes where canvas and raised are close (1.01:1). So it is solved: far enough from
  `--raised` to be perceptible, and still able to carry all three inks.
- **`accentHover`** is a real value for the same reason. An opacity on the fill composites
  it toward whatever is behind the button, which on a light theme lightens it until white
  text fails — measured 3.77:1 in Tokyo Day.

Light-theme yellows always darken noticeably. The published ones are decorative and cannot
carry text on their own surfaces at any size.

## What is generated

Never edit these. They are output:

| path | contents |
|---|---|
| `src/styles/themes/*.css` | one `[data-theme="id"]` block per theme |
| `src/lib/themes.ts` | the `THEMES` manifest, `DEFAULT_THEME`, `resolveTheme` |
| the `:root:not([data-theme])` block in `src/app/globals.css` | the default palette, repeated |

`tests/theme-generator.test.mjs` compares each of them against what the generator would
write, so a hand-edit fails `pnpm test` even when the value is perfectly legal. That test
exists because the checker measures values against the contract and a hand-edited value
can still satisfy it — drift between a generated file and its source was otherwise
invisible.

The comment above the `:root` block is not generated, only the declarations inside it. It
explains why `:not([data-theme])` is load-bearing, which is worth reading before touching
that selector: a bare `:root` has the same specificity as every theme's
`[data-theme="..."]` selector and is declared after them, so it would win against all of
them and pin the whole app to one palette.

## Retiring one, and changing the default

To retire a theme, delete it from `RAW` and run `make themes`. The generated CSS is
removed for you and the command names the `@import` to drop. The checker fails until you
do, so a theme nobody can select cannot ship.

Workspaces and members still holding a retired id keep working: resolution falls back
rather than throwing, which is why both columns are plain text and adding or removing
a theme is never a migration. A retired workspace id falls back to the app default; a
retired member id falls back to the workspace's theme (see `effectiveTheme` in
`src/lib/effective-theme.ts`), so a member is not pinned to the app default while their
workspace has a live theme of its own.

Changing the default is the same edit — `DEFAULT_ID` in `scripts/theme-palettes.mjs`, then
`make themes`. It lives next to the palettes so the manifest and the `:root` fallback
cannot name different themes.

## When it refuses

Nothing is written unless the whole palette passes. The emitter exits non-zero first,
naming the theme and the token:

```
rose-pine-moon  ink  #e0def4 cannot meet the contract on any lightness of its hue
```

That means the grounds are contradictory rather than the seed being wrong — usually a
canvas and a raised surface too far apart for one ink to clear both. `--ink` has to reach
4.5:1 on the canvas and 5.1:1 on the raised surface, and a black canvas with a white
raised surface demands a lightness at or above 0.175 and at or below 0.156 at once. Move
the grounds closer together; no amount of work on the ink will help.

## How a theme reaches the browser

The root layout resolves the effective theme per request — the signed-in member's own
choice for the active workspace (`workspace_members.theme`), else that workspace's
theme — and renders it as `<html data-theme>`, so the first paint is already correct and
there is no flash of the default palette. The lookup is membership-gated and falls back
to the default if anything goes wrong, because a page that cannot read a theme should
still be readable. Outside a workspace route the path names no workspace, so the layout
falls back to the workspace the person last looked at, which the proxy remembers in the
`last_workspace` cookie (`src/lib/last-workspace.ts`): a DM view wears that workspace's
effective theme — the member's own choice included — instead of flipping to the dark
app default whenever the layout re-renders (after posting a message, or on reload). The
cookie is only a hint; the membership-gated lookup still decides, so a stale or edited
cookie paints nothing but the default.

Next reuses that layout across a client-side navigation, so following a link from one
workspace to another would otherwise keep the previous palette until a reload.
`ThemeSync`, mounted under the workspace segment, corrects the attribute when the
effective theme differs from what the document is wearing; callers hand it
`effectiveTheme(memberTheme, workspaceTheme)`. It resolves the id itself
rather than trusting it: an unrecognised value matches no theme block *and* excludes the
`:root:not([data-theme])` fallback, so every token goes unset and the page loses its
colours entirely — worse than showing the wrong ones.

`scripts/check-themes.mjs` refuses any file that sets `data-theme` on the document root
without going through `resolveTheme`. A scoped `data-theme` is fine and is how the picker
paints its swatches: it repaints its own subtree and falls back to the inherited palette.

## Checking

`make themes` runs the checker itself, but it is also part of the suite:

```bash
pnpm test           # everything, including the generator and shape tests
pnpm test:themes    # the 39 contrast checks, per theme
pnpm test:shape     # the shape and palette rules, against the components
```

The checker reads the shipped CSS rather than the palettes it was generated from. That is
deliberate: the generator and the checker are independent statements of the same contract,
so a bug in the solver cannot vouch for itself. The full list of checks and the reasoning
behind each floor is in [DESIGN.md](../DESIGN.md).

## Files

| path | role |
|---|---|
| `scripts/theme-palettes.mjs` | the published palettes, and `DEFAULT_ID` — **edit this** |
| `scripts/solve-themes.mjs` | walks failing values along their hue; run it alone to see the report |
| `scripts/emit-themes.mjs` | writes the CSS, the manifest, and the `:root` fallback |
| `scripts/check-themes.mjs` | the 39 contrast checks, read from the shipped CSS |
| `tests/theme-generator.test.mjs` | generated files match their source; the refusal path holds |
| `src/components/workspace/theme-picker.tsx` | both pickers: the admin's workspace default, and each member's own (with **Use workspace default**) |
| `src/app/(main)/workspace/[workspaceSlug]/user-settings/` | Your settings: Appearance, Chat sounds and Notifications, one page each under a left nav |
| `src/lib/effective-theme.ts` | a member's choice over the workspace default, with fallbacks |
| `src/components/workspace/theme-sync.tsx` | keeps `data-theme` on the effective theme |
