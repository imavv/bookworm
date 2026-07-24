# FORATMA.md — The Bookworm Project, Explained

This is the "story of the code" file. If you come back in six months having forgotten everything, read this top-to-bottom and you'll understand not just *what* the app does, but *why* it's built the way it is — and the little landmines we stepped on so you don't step on them again.

---

## 1. What is Bookworm, in one breath?

Bookworm is a note-taking app for readers. You make a book, then capture what you learned in three ways: **speak it** (voice notes, transcribed on-device), **type it** (quick one-liners), and now **visualize it** (drop places on a map, lay events on a timeline). It's a Progressive Web App (PWA), so it installs to your phone like a native app but is really just a website.

The guiding philosophy, straight from the product owner: *"I remember things better visually."* Everything we build bends toward memory and retention.

---

## 2. The big architectural picture

Think of the app as a **single brain (`App.js`) talking to two memory banks**.

```
                 ┌────────────────────────┐
                 │        App.js          │   ← the entire UI + all logic
                 │  (one giant component) │
                 └───────────┬────────────┘
                             │ calls
                 ┌───────────▼────────────┐
                 │     dataService.js     │   ← the "storage router"
                 └─────┬─────────────┬────┘
          signed out   │             │  signed in
          ┌────────────▼──┐      ┌───▼────────────┐
          │   IndexedDB   │      │   Supabase     │
          │ (in-browser)  │      │ (cloud + auth) │
          └───────────────┘      └────────────────┘
```

The clever bit is `dataService.js`. Every screen just says "save this note" and `dataService` decides *where* it goes: if you're signed in with Google, it writes to **Supabase** (a hosted Postgres database); if you're signed out, it writes to **IndexedDB** (a database that lives inside your browser). The UI never has to care. This is the **Strategy pattern** — same interface, swappable engine underneath.

### Why two memory banks?
Because we wanted the app to be *useful before you sign in* (no friction) but *durable and multi-device once you do*. IndexedDB is the friendly local notebook; Supabase is the cloud filing cabinet. There's even a one-time **migration** that lifts your local notebook into the cloud the first time you sign in (`migrateLocalToCloud`).

---

## 3. The file-by-file tour

| File | Its job |
|------|---------|
| `src/App.js` | **Everything.** All views, all state, all UI. ~2000 lines. One React component. (Yes, that's unusual — see §5.) |
| `src/dataService.js` | The storage router. All the "save/load/delete" functions for both IndexedDB and Supabase live here. |
| `src/supabaseClient.js` | Creates the Supabase connection from environment variables. If the keys are missing, it quietly returns `null` and the app runs in local-only mode. |
| `src/AuthContext.js` | React Context that tracks "who is logged in." Wraps the whole app so any screen can ask `useAuth()`. |
| `src/llmService.js` | Runs a small language model **in your browser** (via WebLLM) to summarize and title voice notes. No server, no API bill. |
| `src/whisperWorker.js` | A Web Worker that runs OpenAI's Whisper speech-to-text model **in your browser** to transcribe recordings. Runs in a worker so it doesn't freeze the UI. |
| `public/index.html` | Loads Tailwind CSS from a CDN (no build step for styling). |

### The "everything runs in your browser" theme
Notice a pattern? Transcription (Whisper) and summarization (WebLLM) both run *locally in the browser*. That's a deliberate privacy + cost decision: your voice never leaves your device, and we never pay per-request AI fees. The tradeoff is a big one-time model download (~500MB for the LLM), which is why there's a loading modal warning you.

---

## 4. How the screens work (the "view state machine")

There's no router library. Instead, one piece of state — `currentView` — decides which full-screen "page" you see:

- `list` → all your books
- `book` → a single book, with tabs
- `voiceRecording` / `voiceDetail` → recording and editing a voice note
- `typeInput` → adding a quick note
- `mapView` / `timelineView` → the new Visualize screens

Inside the `book` view, a *second* piece of state — `activeTab` — switches between **Voice Notes / Quick Notes / Visualize**.

It's a hand-rolled state machine. Crude, but for an app this size it's easier to follow than a routing library with its own concepts.

---

## 5. The elephant in the room: one 2000-line file

`App.js` holds the entire app. Any senior engineer's instinct is to scream "split this up!" And eventually we should. But there's wisdom in *not* prematurely splitting:

- The app is still small and evolving fast. Splitting too early means constantly reshuffling files as the design shifts.
- Everything sharing one scope means no prop-drilling gymnastics — every handler can see every piece of state.

The rule of thumb: **refactor when the pain of finding things exceeds the pain of moving them.** We're near that line. When we cross it, the natural seams are: pull each `currentView` block into its own component, and lift the shared theme/handlers into hooks or context.

---

## 6. Data model cheat-sheet

```
Book        { id, title, author, lastEdited, voiceEntries[], typeEntries[] }
VoiceEntry  { id, rawText, summary, title, timestamp }
TypeEntry   { id, text, timestamp }          // 10-word limit
Location    { id, lat, lng, name, description, timestamp }   // NEW
TimelineEvent { id, year, month?, day?, name, description, timestamp }  // NEW
```

In Supabase these are tables (`books`, `voice_entries`, `type_entries`, `locations`, `timeline_events`). Child tables link to `books` by `book_id` and inherit ownership through it (see the RLS note in the changelog).

---

## 7. Changelog — the growing logbook

Newest entries at the bottom. Each entry: **date · what changed · the decisions & tradeoffs.**

### 2026-07-24 · Added the "Visualize" feature (Maps + Timeline)

**What changed**

A new **Visualize** tab on the book page, opening a small landing screen with two doors:
- **Locations (globe):** an interactive map (Leaflet + OpenStreetMap) where you search for a place, drop a pin, and label it with a name + description. Pins show callouts, can be deleted, and the map auto-flies to your most recent pin when you open it.
- **Timeline (clock):** a vertical dotted timeline of events. Add an event with a year (BC allowed via negative numbers), optional month/day, name, and description. Events sort oldest-first, Wikipedia-"On This Day" style — but without the "X years ago" label, which makes no sense for a book about ancient Rome.

New data lives in two Supabase tables, `locations` and `timeline_events`, plus six new functions in `dataService.js`.

**The decisions & tradeoffs**

- **Leaflet + OpenStreetMap, not Google Maps.** The PRD floated "gmaps API (or other open source?)". Google Maps needs an API key *and* a billing account — real setup friction and a recurring bill risk for a personal app. Leaflet with OSM tiles is free, keyless, and open-source, and it gives us everything asked for (pins, callouts, pinch-zoom). The place-search bar uses **Nominatim**, OSM's free geocoder. Tradeoff: Nominatim has a polite-use policy (≤1 request/second), so we **debounce** the search box by 450ms rather than firing on every keystroke. For a single-user app that's plenty.

- **Cloud-only, on purpose.** Unlike voice/quick notes, Visualize data only saves when you're signed in. Why? The map tiles need internet anyway, and it kept the first version simple — no IndexedDB mirror to keep in sync. The Visualize tab shows a friendly "sign in to use" card when logged out. If we later want offline pins, the `dataService` seam is ready for it.

- **Timeline sorting is done in two places, deliberately.** The database query orders by year → month → day → created_at, but we *also* re-sort in JavaScript after inserting a new event. That avoids a full re-fetch just to slot one event into the right spot. Small duplication, snappier UX.

**Bugs & landmines we hit (learn from these)**

1. **Leaflet's invisible markers.** Out of the box, Leaflet markers vanished — no pin, just a clickable ghost. Classic gotcha: Leaflet loads its marker images by a relative path that **webpack rewrites and breaks**. The fix is the little incantation at the top of `App.js` that re-points `L.Icon.Default` at the bundled image files via `require(...)`. If pins ever disappear again, this is the first suspect.

2. **The map ate our buttons (z-index wars).** Leaflet maps set their own stacking order (panes sit around z-index 400–700). Our search bar and "+" button kept hiding *behind* the map. Fix: the overlays use a deliberately high `z-[1000]`, and modals `z-[1100]`. Lesson: when a third-party widget manages its own z-index, you have to explicitly out-rank it.

3. **`min-h-0` on the flex map container.** A flexbox child won't shrink below its content by default, which made the full-height map overflow the screen. Adding `min-h-0` to the map's flex wrapper lets it actually fill the remaining space. This is one of those CSS flexbox papercuts everyone rediscovers.

4. **Row-Level Security (RLS) on child tables.** The new tables have no `user_id` of their own — they belong to a book, and the *book* has the owner. So their Supabase RLS policies check ownership *through the parent*: `exists (select 1 from books b where b.id = book_id and b.user_id = auth.uid())`. This mirrors how `voice_entries`/`type_entries` already work. Get this wrong and either everyone sees everyone's data (too loose) or nobody can save (too tight).

**How a good engineer approached this**

We didn't write a line of feature code until the ambiguous PRD questions were nailed down: *which* map provider (cost implications), *where* data lives (cloud vs local), and *how* the timeline sorts. Cheap questions up front beat expensive rewrites later. We also ran the production build (`npm run build`) as the source of truth for "does it compile," rather than trusting a hand-rolled linter command — always let the real toolchain be the judge.

**Setup note for future-you:** these features need the two Supabase tables to exist. The `CREATE TABLE` + RLS SQL was provided at build time; if the tables are missing, Visualize will silently save nothing (the errors land in the browser console). Run that SQL in the Supabase dashboard before expecting pins and events to persist.

---

### 2026-07-24 — Map view: stop the search bar and add button falling off the edge of the screen

**What changed:** The Locations map view now sizes itself to `calc(100vh - env(safe-area-inset-top) - env(safe-area-inset-bottom))` instead of a flat `h-screen` (100vh).

**The bug (and why only the map hit it):** On an iPhone, the search bar was tucked under the notch/Dynamic Island at the top and the round blue "+" button was sliced off by the home-indicator bar at the bottom. The culprit is a subtle interaction we'd set up ourselves. Our `body` (in `index.html`) already carries `env(safe-area-inset-*)` padding so content dodges the notch and the home bar. Every other screen uses `min-h-screen`, which is happy to *grow* inside that padded body. But the map view is special: it needs a *fixed* height so the map fills exactly the space between the header and the bottom, so it used `h-screen` = a rigid 100vh.

Here's the trap: 100vh is the **whole physical screen**, notch to home-bar. Drop a rigid 100vh box inside a body that's *already* been pushed down by the top inset, and the box's bottom now hangs the same distance *below* the visible area. The map's floating overlays — search bar pinned near the top, "+" pinned near the bottom — ride along and end up in the very regions iOS reserves for its own UI. Think of it like hanging a curtain cut to the full wall height, then standing the whole rail up on a plinth: the top's fine, but now the hem pools on the floor and out the door.

**The fix & the tradeoff:** Subtract both insets from the height so the map box fits *between* the safe edges rather than spanning the raw screen. One line, no new markup, and the overlays (`top-4` / `bottom-6`) are automatically back inside the visible frame because they're measured from a container that now ends in the right place. Tradeoff: we hard-wire the map view to the safe-area model. That's fine — it already assumed a full-screen, app-like layout, and on desktop the insets resolve to `0` so nothing changes there.

**Lesson:** `100vh` is not "the screen you can see" — on modern phones it's "the screen including the parts the OS owns." The instant you mix a fixed `vh` height with `viewport-fit=cover` + safe-area padding, do the subtraction yourself. `min-h-screen` layouts get away with ignoring this because they flex; fixed-height ones don't.

---

### 2026-07-24 — Editable pins & events, and duplicate-year timelines that behave

**What changed:** Two things that were add-and-delete-only are now fully editable, and the timeline stopped being fussy about repeated years.

- **Edit a map pin.** The pin's popup grew an "Edit" button next to "Delete". It opens a small modal to rename the pin or rewrite its description (coordinates stay put — if a pin is in the wrong *place*, that's a delete-and-re-search, not an edit). Backed by a new `updateLocation` in `dataService`.
- **Edit a timeline event.** Each event on the vertical line now has a pencil next to its trash can. The pencil reuses the *same* "Add event" modal, just pre-filled and re-titled "Edit event" — one form, two jobs. A new `editingEventId` state is the toggle: `null` means we're adding, a real id means we're editing. Backed by a new `updateTimelineEvent`.
- **Duplicate years, done right.** You can now put two (or ten) events in the same year and each is its own point on the line — no merging, no silent renumbering. And when several same-year events have no month/day to separate them, they now sort **newest-created first** instead of oldest, so the pin you just dropped lands at the *top* of that year where you're looking, not buried at the bottom.

**The interesting decision — one comparator, one home.** Previously sorting lived in two places: the Supabase query (`ORDER BY year, month, day, created_at`) *and* a re-sort in JS after each insert. That was fine until the new rule — "undated same-year events, newest first" — which SQL's `nullsFirst` ordering simply can't express (it wants ascending `created_at`, we now want descending, but *only* for the dateless rows). So we pulled all the ordering logic into a single `sortTimelineEvents` comparator in `App.js` and call it in both spots that produce the list: after the initial load and after every add/edit. The database still returns a sensible order, but the client is now the single source of truth for *how the line reads*. Lesson: when your sort rule gets a special case the datastore can't model, stop fighting the `ORDER BY` and own the ordering in one client-side function — duplicated-but-consistent beats clever-but-split.

**A subtle correctness note.** The edit path updates the event/pin *in place* in React state (`map` over the list, swap the matching id) rather than re-fetching from Supabase. Snappier, and it avoids a flash of stale data — but it means the returned object from `updateTimelineEvent`/`updateLocation` has to be shaped exactly like the ones already in state (same fields, `timestamp` derived from `created_at`). Get that shape wrong and you'd get React key-stable rows with missing fields. The cloud helpers return the full re-mapped object precisely so the swap is seamless.
