# Room extras

Room extras are desktop-only, requiring a window at least 1024px wide and a fine pointer with hover. Phones and tablets, including desktop-mode iPads and Android tablets, show no decorations, stopwatch or extension chooser. Touch-enabled Linux browsers are conservatively excluded because Android desktop mode identifies as Linux. Saved room choices remain available on desktop. Narrowing a desktop window unmounts the live extras and stops their polling and animations. An unfinished selection draft stays in the settings dialog; widen the window to continue, or discard only the extension changes and save other fields.

Open the room list's cog, **Your settings → Your room setup**, or **Room settings** (the cog) in your room's toolbar, then **Choose extensions**. That cog also appears in shared rooms for workspace owners/admins; visitors have no **Your room setup** entry. Add or remove items, try the local preview, then **Save Changes**. Cancel leaves the room unchanged. Everyone in the room sees the saved choices after the next successful poll (normally five seconds).

The installed catalog contains Romeo the dog, Marmalade the orange tabby, a field mouse, marching ants, a potted plant and a stopwatch. All six can share a room. There is no upload or installation control. A room's tenant and workspace owners/admins can change its choices. Only workspace owners/admins manage shared rooms.

The same settings form has **Room visibility**: **Show who is in** (the default for new and existing rooms), **Show number of people**, or **Presence only**. Presence only shows the room owner's presence status, without occupancy or a count. The door still controls entry independently; people admitted to or already inside the room can see who is there. Save applies the visibility choice with the other room changes.

Click or tap Romeo or Marmalade to pet them. Enter or Space works too. With a precise pointer, Romeo's nose and tummy have different reactions. Marmalade takes walks, curls up for naps and kneads with his front paws when you pet him. Petting is local and silent. **Hide decorations** affects only your browser and keeps the stopwatch visible. The preference is `huddlecafe.room-extensions.hide-decorations`. Reduced motion keeps the pets and ants still while retaining immediate petting feedback.

The stopwatch is shared. The tenant and workspace owners/admins can start, pause, resume or reset it; other members can read it. It survives reload and unrelated decoration edits. Removing it and saving resets it. The catalog's stopwatch is a private preview and never changes the room.

**Expand shared screen** temporarily gives the screen share more room. **Return to room layout** restores the previous chat and room layout without discarding the chat draft. Extensions never start audio, change a camera or microphone, or join another call.

## Recovery

### conflict

Another person changed something you are saving. Review the saved values and your draft, choose which changes to keep, then deliberately Save again. An unrelated field can be saved independently. Stopwatch commands also check the room selection and timer revision; refresh after a conflict before trying again.

### failed

If a save loses its connection, its outcome may be unknown even if the server saved it. The form retains the draft in this signed-in tab and reads the current room independently. Review or use **Check again**; it does not automatically repeat a write. The read deadline is ten seconds; the mutation waiting deadline is thirty seconds. Drafts are in memory and do not survive a page reload or signing out.

A failed decoration has one explicit Retry. If that fails, reload. For a broken runtime, append `?room-extras=off` to the room URL (or `&room-extras=off` if it already has a query). This bypasses live decorations and all executable previews while leaving settings available to remove an item. Room navigation preserves this parameter. Saved data remains unchanged.

### disabled

The operator has temporarily disabled room extensions. Saved selections remain intact. Ordinary room fields can still be saved; explicitly discard any unsaved extension changes first.

### validation

Select only entries offered by this server. Up to six entries are allowed, with no duplicate IDs. A retired entry remains named and removable; it cannot run or be newly added. Reload after a deployment when the client asks for a compatible catalog.

### unauthenticated

Sign in again. Drafts are scoped to the signed-in user and room.

### forbidden

The room tenant or a workspace owner/admin must make this change. A shared room has no tenant controller.

### not_found

The room is gone or no longer in one of your workspaces. The response does not reveal another workspace's room data.

## Maintainer contract

`src/lib/room-extensions/catalog.ts` is the server-owned catalog. Stable IDs and integer config versions identify entries. Bump `CATALOG_BUILD` whenever a catalog/runtime change is incompatible with already-open clients. `validation.ts` strictly validates configuration and byte limits. Current entries accept only `{}`. No module path, remote asset URL or user HTML is accepted. Executable modules are literal dynamic imports in `components/office/extensions/registry.ts`; metadata alone cannot execute code.

A decorative module exports `activate(host)` and returns cleanup. The host gives it one mount, a namespaced instance ID, reduced-motion state, guarded local listeners, a shared scheduler and polite announcements. Register timers only through the scheduler; return 200 from an idle tick for a five-Hz cadence. Use local shipped art and keep activity inside the mount. Dispose every resource. One failing module must not affect siblings or the call. Do not request media or listen to global pointer movement.

To add a trusted entry: implement the module, add its literal loader and manifest, define its strict config schema/version, add licensed preview art, then test live/preview co-mount, cleanup, reduced motion, keyboard focus, safe mode and mobile exclusion. Interactive utilities need typed server actions with transactional authorization and revision checks; the stopwatch demonstrates this separation. Do not give decorative modules a generic mutation dispatcher.

`office_extensions` stores selection/config and stable instance revisions. `office_stopwatches` references its selected parent with a cascading composite foreign key. `offices` holds aggregate selection and separate revisions for name, description, sign and room visibility. A settings save checks raw values and revisions, then applies a transactional diff; retained stopwatch rows are never replaced. GET reads never write. Timer displays extrapolate from server timestamps with a local monotonic clock.

One actor-scoped feed coordinates each active room's same-origin, noncached GET. It coalesces reads, pauses periodic reads in hidden tabs, aborts on final unsubscribe, ignores old generations and orders data revisions separately from current server authority. Mutation success cannot restore withdrawn permissions or disabled availability. Only subscribed rooms allocate a feed; the last subscriber removes its coordinator; no active listener, interval or frame chain survives disposal.

`ROOM_EXTENSIONS_ENABLED=false` is a runtime server switch, documented in [Room extras: turn off and recover](OPERATIONS.md#room-extras-turn-off-and-recover). It defaults to enabled; invalid values fail closed and warn once. No browser rebuild is required for the environment setting, but the process must restart.

### First local selection

Use the Node, pnpm and Docker prerequisites in [README.md](../README.md), then run `make dev` from the checkout. This installs dependencies, starts or shares the development services, migrates and seeds the local database, and serves the app at `http://localhost:3000`.

1. Choose **Sign in as Admin** and open the seeded development workspace.
2. On a desktop with a window at least 1024px wide, open the cog beside **Admin’s Office**.
3. Choose **Choose extensions → Add Potted plant → Save Changes**.
4. Enter Admin’s Office and reload. The plant should remain selected and visible. Open the chooser again, remove it and Cancel to verify that a preview change does not change the saved room.

Run the focused checks with:

```bash
node --import tsx --test tests/room-extensions.test.mjs tests/room-extension-runtime.test.mjs tests/office-components.test.mjs tests/stage-layout.test.mjs
```

This is a reproducible walkthrough, not a claim that a new human maintainer has completed a timed first-use trial.

### The complete plant example

The shipped plant needs no configuration. Its metadata entry in `catalog.ts` is serializable; `preview` is a deployment-owned asset, never a user-provided URL:

```ts
const plant: ExtensionManifest = {
  id: "plant",                 // Stable persistence key; do not rename it.
  formatVersion: 1,
  configVersion: 1,             // Version of the strict configuration contract.
  title: "Potted plant",
  description: "A quiet bit of green. No watering required.",
  category: "Decoration",
  slot: "accessory",
  preview: "/room-extensions/plant.svg",
};
```

The catalog creates `{ extensionId: "plant", configVersion: 1, config: {} }`. `validation.ts` checks the ID and version and applies `z.object({}).strict()` to this empty default. An added configuration option requires an explicit per-entry validator and default; do not put executable validation in public metadata.

The registry maps the key to a literal bundled import:

```ts
plant: () => import("./modules/plant")
```

`modules/plant.ts` contains the entire implementation:

```ts
import type { ExtensionHost } from "../host";

export function activate(host: ExtensionHost) {
  const plant = document.createElement("img");
  plant.src = "/room-extensions/plant.svg";
  plant.alt = "Potted plant";
  plant.className = "extra-plant";
  host.mount.append(plant);       // Only this instance's owned mount.
  return () => plant.remove();   // The host calls cleanup on removal/failure.
}
```

No scheduler or listener is needed for a static plant. Its size and position live in `.extra-plant` and `.extension-slot-plant` in `src/styles/room-extensions.css`. Current placement is explicitly styled per installed ID; adding another ID also requires its slot CSS. The manifest's `slot` describes its role but does not automatically allocate layout. Keep live and preview instances isolated and check the shared scene at the supported desktop widths.

### Version compatibility

| Change | Required handling |
| --- | --- |
| Compatible module or artwork fix | Keep the selection ID and config version; deploy the bundled code/assets together. |
| Configuration shape changes | Add a strict validator and default, increment `configVersion`, and explicitly handle retained older rows. Unsupported rows stay inert and removable. |
| Catalog or runtime incompatible with open clients | Change `CATALOG_BUILD`; clients require a reload instead of executing a mismatched catalog. |
| Entry retired | Remove its loader/catalog availability; preserve its named stored selection until a controller removes it. |
| Runtime disabled | Pass exactly `false`; an unset value defaults to enabled, while empty or other invalid values remain disabled. Restart only the app process/container. |
| Application rollback or database restore | Follow the additive rollback steps in [Migrations and rollback](RECOVERY.md#migrations-and-rollback). Reload open clients after restoring a database so cached revision counters cannot retain pre-restore state. |

Unreadable stored configurations are inert. Saving another selection preserves their original bytes; remove and re-add the affected entry deliberately to replace its state.

## Attribution

Romeo's SVG artwork is adapted from [Sam Saffron's term-llm-romeo](https://github.com/SamSaffron/term-llm-romeo), revision `f09b6323a72a13cc73453f71cb91e3d6b6dfdbfa`, under MIT. The full notice ships in `public/room-extensions/ROMEO-LICENSE.txt`. The catalog and lifecycle take inspiration from [term-llm extensions](https://term-llm.com/guides/extensions/) and [BUILD_A_PET.md](https://github.com/SamSaffron/term-llm-romeo/blob/main/docs/BUILD_A_PET.md). Huddle Cafe provides its own room permissions, persistence, disposal and shared stopwatch. Marmalade and the plant, mouse, ants and stopwatch preview SVGs were drawn for Huddle Cafe.
