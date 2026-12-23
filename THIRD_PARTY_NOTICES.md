# Third-party notices

Huddle Cafe is released under the [GNU AGPL-3.0](LICENSE), version 3 only. It also contains, or serves to your
members' browsers, material made by others. npm packages are not listed here: each carries its
license in its own package, and `pnpm-lock.yaml` lists every one with its exact version. This
file lists the rest: files copied or adapted into this repository, and files the build takes
from a package and serves from your server as its own.

## Noise suppression

The build copies three files from the `@workadventure/noise-suppression` package (version
0.2.0, a development dependency) into `/_next/static/media/`, and every member's browser
downloads them from your server. [docs/NOISE_SUPPRESSION.md](docs/NOISE_SUPPRESSION.md) says
what they do.

| File | What it is | License |
| --- | --- | --- |
| `deepfilternet-worklet-processor.js` | The AudioWorklet that runs the model, from `@workadventure/noise-suppression` | MIT, Copyright (c) 2026 WorkAdvetu.re (as written in the package's `LICENSE`) |
| `df_bg.wasm` | libDF, DeepFilterNet's Rust implementation, compiled to WebAssembly by the package's build from DeepFilterNet commit `d375b2d` | MIT or Apache-2.0, at your option, Copyright (c) Hendrik Schröter |
| `DeepFilterNet3_onnx.tar.gz` | The DeepFilterNet3 model weights, unchanged from DeepFilterNet | MIT or Apache-2.0, at your option, Copyright (c) Hendrik Schröter |

- **@workadventure/noise-suppression**: <https://github.com/workadventure/noise-suppression>.
  Its MIT license ships in the package (`node_modules/@workadventure/noise-suppression/LICENSE`).
- **DeepFilterNet**: <https://github.com/Rikorose/DeepFilterNet>. Its README states that all
  code and model weights in the repository are dual-licensed under the MIT license
  (`LICENSE-MIT`) or the Apache License, Version 2.0 (`LICENSE-APACHE`), at your option. The
  npm package does not include those two files; they are in the DeepFilterNet repository and
  in the package's source repository beside its WebAssembly build.
- `df_bg.wasm` also links the Rust libraries libDF depends on. The binary carries an Apache
  License 2.0 notice from The Khronos Group Inc. among them.

The package contains other models (DTLN, Silero VAD) and an ONNX runtime. Huddle Cafe does
not import them, and the build does not serve them.

## Room extras and sign-in artwork

| Files | Origin | License |
| --- | --- | --- |
| `public/room-extensions/romeo-belly.svg`, `romeo-sit.svg`, `romeo-sleep.svg`, and the SVG in `src/components/office/extensions/modules/romeo-art.ts` | Adapted from [term-llm-romeo](https://github.com/SamSaffron/term-llm-romeo), revision `f09b6323a72a13cc73453f71cb91e3d6b6dfdbfa` | MIT, Copyright (c) 2026 Sam Saffron. Full text: [`public/room-extensions/ROMEO-LICENSE.txt`](public/room-extensions/ROMEO-LICENSE.txt) |
| `public/room-extensions/plant.svg`, `mouse.svg`, `ants.svg`, `stopwatch.svg` | Drawn for Huddle Cafe | Huddle Cafe's AGPL-3.0 license |

The sign-in illustration in `src/app/login/cafe.webp` uses the seated Romeo
artwork above as a reference. The same attribution applies to Romeo in that scene.

[docs/ROOM_EXTENSIONS.md](docs/ROOM_EXTENSIONS.md#attribution) has the full attribution.

## Fonts

| Font | How it ships | License |
| --- | --- | --- |
| Geist and Geist Mono | `next/font/google` downloads them from Google Fonts at build time; your server then serves them | SIL Open Font License 1.1, Copyright The Geist Project Authors ([vercel/geist-font](https://github.com/vercel/geist-font), `OFL.txt`) |

## UI components

The primitives in `src/components/ui/` started as [shadcn/ui](https://ui.shadcn.com)
components, which are copied into a project rather than installed, and have since been
changed. shadcn/ui is under the MIT license, Copyright (c) shadcn.

## Colour themes

The theme palettes in `scripts/theme-palettes.mjs` start from the colours these projects
publish, then are adjusted until every theme meets the contrast rules in `DESIGN.md`. Only
the colour values are used; no file from these projects is copied.

| Themes | Project | License |
| --- | --- | --- |
| Tokyo Night | [enkia/tokyo-night-vscode-theme](https://github.com/enkia/tokyo-night-vscode-theme) | MIT, Copyright (c) Enkia |
| Tokyo Night, Tokyo Day (its values match the "day" style) | [folke/tokyonight.nvim](https://github.com/folke/tokyonight.nvim) | Apache License 2.0 |
| Catppuccin Mocha, Catppuccin Latte | [catppuccin/catppuccin](https://github.com/catppuccin/catppuccin) | MIT, Copyright (c) Catppuccin |
| Gruvbox Dark, Gruvbox Light | [morhetz/gruvbox](https://github.com/morhetz/gruvbox) | MIT/X11, as its README states |
| Nord, Nord Snow Storm | [nordtheme/nord](https://github.com/nordtheme/nord) | MIT, Copyright (c) Sven Greb |
| Everforest Dark, Everforest Light | [sainnhe/everforest](https://github.com/sainnhe/everforest) | MIT, Copyright (c) sainnhe |
| Rosé Pine, Rosé Pine Dawn | [rose-pine/rose-pine-theme](https://github.com/rose-pine/rose-pine-theme) | MIT, Copyright (c) Rosé Pine |

## Room wallpapers

The photos in `public/wallpapers/` come from [Unsplash](https://unsplash.com) and are under
the [Unsplash License](https://unsplash.com/license), not this repository's: they may be used,
changed and shared at no cost, but not sold unaltered or gathered into a service that competes
with Unsplash. Each is cropped to 1600 x 1000 with a small version beside it. The second column
is the photo's name on `images.unsplash.com`.

| File | Source |
| --- | --- |
| `mountains.webp` | `photo-1506905925346-21bda4d32df4` |
| `beach.webp` | `photo-1507525428034-b723cf961d3e` |
| `lake.webp` | `photo-1472214103451-9374bd1c798e` |
| `desert.webp` | `photo-1509316785289-025f5b846b35` |
| `canyon.webp` | `photo-1464822759023-fed622ff2c3b` |
| `aurora.webp` | `photo-1531366936337-7c912a4589a7` |
| `forest.webp` | `photo-1441974231531-c6227db76b6e` |
| `ocean-waves.webp` | `photo-1518837695005-2083093ee35b` |
| `city-skyline.webp` | `photo-1477959858617-67f85cf4f1df` |
| `night-lights.webp` | `photo-1519501025264-65ba15a82390` |
| `bridge.webp` | `photo-1449824913935-59a10b8d2000` |
| `architecture.webp` | `photo-1486406146926-c627a92ad1ab` |
| `gradient-waves.webp` | `photo-1557672172-298e090bd0f1` |
| `paint-swirl.webp` | `photo-1541701494587-cb58502866ab` |
| `color-splash.webp` | `photo-1550859492-d5da9d8e45f3` |
| `neon-lines.webp` | `photo-1557682250-33bd709cbe85` |
| `minimal-desk.webp` | `photo-1497366216548-37526070297c` |
| `plants.webp` | `photo-1459411552884-841db9b3cc2a` |
| `coffee.webp` | `photo-1495474472287-4d71bcdd2085` |
| `library.webp` | `photo-1524758631624-e2822e304c36` |

The moving patterns are drawn by the project's own shader (`src/lib/wallpaper-shader.ts`).

## App icons

The cup icon (`src/app/favicon.ico`, `src/app/apple-icon.png`, `public/icon-*.png`) and
`docs/assets/social-preview.png` are Huddle Cafe's own artwork, made for the project by
Metadot and covered by this repository's license. They are not third-party material; they are
listed here so nobody goes looking for an outside source.

## Sounds

There are no sound files. Every sound the app makes, including the chat cues, the knock and
the ghost on the gate page, is synthesized in the browser with the Web Audio API
(`src/lib/audio/`).
