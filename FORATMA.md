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

---

### 2026-08-04 — Photo carousels for map pins, Google Maps style

**What changed:** Picking a place from the map's search bar now slides up a bottom sheet with a swipeable carousel of up to 5 photos of that place (the carousel takes ~40% of the screen), above the name/description form. Tapping a saved pin opens the same sheet — photos, name, description, Edit and Delete. The old cramped Leaflet popup is gone; pins are now tap-to-sheet, like Google Maps.

**Where the photos come from — and why not Google Images.** The ask was "Google Images?", but Google retired its free image-search API years ago; the closest thing (Programmable Search) wants an API key, a custom search engine, a billing account, and caps out at 100 free queries a day. That's the exact trio of frictions (key + setup + bill risk) that made us pick Leaflet over Google Maps. So we stayed in the open-data family: **Wikimedia Commons**, free and keyless with CORS enabled (`origin=*`). The clever bit: we already have the pin's coordinates from Nominatim, so the first query is a **geosearch** — "photos actually taken within 10 km of this point" — which returns the real castle, the real harbor, not stock imagery. If the neighborhood is photo-thin, a second text search on the place name tops the list up to 5. A filename regex filters out the SVG maps, PDFs and audio files that Commons mixes in with photos.

**Where the photos live.** Supabase gets a `images jsonb` column on `locations` holding `[{url, title}, …]` — five *links*, a few hundred bytes, not five image files. Storing binaries would chew through the free tier's storage and bandwidth for data that Wikimedia is already happy to serve. Fetch happens **once, at save time**; saved pins open their carousel instantly with zero API calls. Pins saved before this feature get a lazy **backfill**: first tap fetches photos, shows them, and quietly writes them to Supabase so the second tap is instant. (If zero photos are found we deliberately *don't* store the empty result — leaving it unset means we retry on a later open, when Commons may have grown.)

**The carousel is not a library.** It's a plain scrolling div with CSS **scroll-snap** (`snap-x snap-mandatory` + `snap-center` slides). Native touch physics for free, zero dependencies, works everywhere. Each slide is 88% wide so the next photo peeks in from the right — that sliver *is* the UI hint that you can swipe; no arrows or dots needed (a small "2/5" badge gives position).

**Two traps we sidestepped:**
1. **Stale async responses.** Pick "Paris", then quickly pick "Rome" — the Paris photo fetch may resolve *after* Rome's and clobber it. Classic race. Fix: a `useRef` sequence counter; every fetch grabs a ticket number, and a response is dropped unless its ticket is still the latest. Cheaper than AbortController and just as effective at this scale.
2. **Fixed-position vs safe areas, round two.** The bottom sheet is `position: fixed` at `bottom: 0` — and fixed elements anchor to the raw viewport, ignoring the body's safe-area padding entirely (the same physics as the 100vh map bug we fixed earlier, from the other direction). The sheet carries its own `padding-bottom: env(safe-area-inset-bottom)` so the Save button clears the iPhone home indicator.

**One deliberate omission:** editing still only covers name/description — the photos aren't hand-curatable yet (no "remove this image" or "add my own URL"). The `images` column is just an array, so per-image curation is a UI problem, not a schema problem, whenever we want it.

**Testing caveat:** the dev sandbox's network policy blocks wikimedia.org, so the Commons queries were built against the documented API rather than live responses. First check on the deployed app: pick a famous place and confirm 5 photos appear. If the carousel is empty for *everything*, suspect a typo'd query param, not missing data.

---

### 2026-08-04 — Pin description moved above the carousel

**What changed:** In the saved-pin bottom sheet, the description now sits directly under the pin's title, above the photo carousel, instead of below it.

**Why it reads better:** The sheet is scrollable and the carousel eats ~40% of the screen, so anything underneath it started below the fold on smaller phones — your own note about *why* a place matters was the one thing you had to scroll to find. Ordering is now title → your words → photos → actions, which puts the two text elements together as a single unit and treats the photos as supporting evidence rather than the headline. Margins were swapped along with the blocks (`mb-3` on the description, `mb-4` under the carousel) so the spacing rhythm survives the reshuffle.

**The small lesson:** in a bottom sheet, vertical order *is* information hierarchy — whatever sits above the tallest element is what the user actually reads. A big media block silently demotes everything after it.

---

### 2026-08-04 — A "reorient" button that knows when it's needed

**What changed:** The map grew a small crosshair button that flies you back to your most recently saved pin. It sits directly above the "+" button, and — the neat part — it only appears when *none* of your saved pins are on screen. Pan back into view and it quietly disappears.

**Why self-hiding beats always-on.** A button that's always there is a button you have to look past forever, even in the 95% case where you're already looking at your pins. Making it conditional turns it from furniture into a response: it shows up exactly when you're lost, which is the only moment it means anything. Google Maps' recenter button works the same way, and it's worth noticing *why* that feels good rather than just copying the shape.

**How it knows.** A tiny headless component, `MapViewportWatcher`, lives inside the `MapContainer` (it has to — `useMap`/`useMapEvents` only work inside that React context). On every `moveend`/`zoomend` it asks Leaflet for the current bounds and checks `bounds.contains(...)` for each pin, reporting a single boolean up to `App`. It also re-checks when the pin list itself changes, so deleting the one visible pin correctly summons the button. Setting a boolean that hasn't changed is free — React bails out of the re-render when state is `Object.is`-equal — so this fires constantly during a pan without causing churn.

**The bug that would have bitten in a week.** `MapFlyTo` triggers off the *identity* of its `target` prop, not its contents. So `setFlyTarget([lat, lng])` works because a fresh array literal is never reference-equal to the previous one. Had I "optimized" by reusing a cached array or storing the target as a stable object, clicking reorient twice in a row would silently do nothing the second time — the classic "why does my button only work once?" mystery. There's a comment on `reorientMap` saying exactly this, because the code looks needlessly wasteful otherwise and a well-meaning future refactor would break it.

**Layout note:** rather than hand-computing a `bottom-24` offset to stack the new button above the old one, both now live in one `flex flex-col gap-3` container anchored at `bottom-6 right-6`. The stack stays correct no matter which buttons are visible — magic-number offsets are how floating UI drifts out of alignment the moment anything changes size.

---

### 2026-08-04 — The Visualize cards learn to show their contents (and the book card stops lying)

**What changed:** Three previews, one theme — surfaces that used to be blank doors now show what's behind them.

1. **Locations card** (Visualize tab): shows your latest saved pin — up to 3 of its photos in a tight no-swipe collage, the pin's name, and when you saved it. Falls back to the old "Pin notable places…" copy when the book has no pins.
2. **Timeline card**: shows the most recently added event — its date in timeline blue, its name, a dotted left border echoing the real timeline's vertical line — plus the saved date.
3. **Home page book card**: a book with no voice/quick notes but *with* Visualize content no longer claims "No notes yet". It previews the last-saved pin or event title, prefixed 📍 or 🕓 so you can tell what kind of thing you're looking at.

**How the data flows (two different plumbing jobs):**

- The *book list* fix runs through `getAllBooksCloud`: two extra Supabase queries (locations + timeline events, fetching only `book_id, name, created_at` — no reason to drag image URLs and descriptions across the wire for a one-line preview) joined client-side into a per-book `latestVisual = { kind, name, timestamp }`. One newest-wins sort across both kinds, exactly like the note preview picks across voice and type entries.
- The *Visualize tab* previews are a `useEffect` that fires when the tab is visible, fetching the book's pins and events. The subtle dependency: **`currentView` is in the dependency array on purpose.** Add a pin, hit Back — the view flips `mapView → book`, the effect re-runs, and your new pin is already in the preview. Without that dependency, the card would show stale content until you switched tabs. A `cancelled` flag in the cleanup guards against a slow response landing after you've moved to another book.

**A deliberate non-feature:** the collage doesn't lazily backfill photos the way the pin sheet does. If your latest pin predates the carousel feature and has no stored images, the card just shows the name — tap through to the map once and the sheet's backfill will populate it. Two components fighting to write the same backfill would be a race for zero user benefit.

**Lesson worth keeping:** preview data wants a *narrower query*, not a reused one. It's tempting to call the existing full-fat fetchers everywhere; but the book list loads *N* books at once, and shipping every pin's image array for all of them to render one line of text is how apps get slow quietly. Select only the columns the surface actually renders.

---

### 2026-08-07 — Three ways out of the pin sheet, and books that remember where you were

**What changed:**

1. **The pin sheet now closes like a native one.** Previously the only exit was the X button — muscle memory says tap-the-map or swipe-down, and both did nothing. Now all three work.
2. **Books open on the tab of their last entry.** Open a book whose last activity was a map pin → you land on Visualize. Last touched a quick note → Quick Notes. Empty books and ties default to Voice Notes, as before.

**How the dismissal works, and the two traps inside it:**

- *Tap the map:* a headless `MapClickHandler` inside the `MapContainer` (it must be inside — `useMapEvents` reads React context that only exists there). The free gift from Leaflet: marker taps fire their own handlers and are not map clicks, so tapping pin B while pin A's sheet is open correctly *switches* sheets rather than closing A and doing nothing.
- *Swipe down:* the sheet became a `DismissibleSheet` component with real touch handling — the sheet visually follows your finger, and past a 90px drop it dismisses; otherwise it springs back. Trap #1: the sheet contains a **horizontally** swipeable carousel and a **vertically** scrollable body. A naive "any downward touch = dismiss" would eat both. The fix is axis-locking: the gesture only arms after ~8px of movement that is (a) predominantly vertical, (b) downward, and (c) started when the sheet's scroll was at the top. Carousel swipes and mid-sheet scrolling pass through untouched. Trap #2: the transform must have `transition: none` *while* dragging (the finger is the animation) and a spring transition only on release — one always-on transition makes the sheet feel like it's dragging through honey.

**The "resume where you left off" logic** is a three-way max: newest voice note vs newest quick note vs the `latestVisual` timestamp that the book list already fetches for its preview text (feature synergy — the plumbing laid for the previews got a second customer for free). Deliberate scoping: Visualize wins only when *strictly* newest, so an old book from before Visualize existed behaves exactly as it always did.

**Lesson:** every gesture your UI *looks like* it supports is a promise. A bottom sheet with a drag-handle bar advertises swipe-to-dismiss; shipping the look without the gesture reads as broken, not minimal. If you draw the affordance, wire it.

---

### 2026-08-07 — The page that opened halfway down

**The symptom:** Open a book whose note is longer than the screen and the page header is already scrolled off the top. Short notes were fine.

**The cause — and why it wasn't the tab feature.** The natural suspect was the "open on your last tab" change from earlier today, but it was innocent. This is a plain single-page-app scroll bug that has been there the whole time: every view in Bookworm is its own `min-h-screen` block, so the thing that scrolls is the *window itself*. Swapping `currentView` from `'list'` to `'book'` replaces the contents of the page but never touches the scroll offset. So if you tapped a book card from 400px down the list, the book view rendered with the window still at 400px.

The "only long entries" clue is the giveaway, and it's a nice piece of deduction: the browser clamps scroll to the maximum the content allows. A short note makes a short page whose max scroll is 0, so the offset silently collapsed to the top and everything looked correct. A long note makes a tall page that can honor 400px — so the bug only surfaced where there was enough content to hold the bad offset. The tab feature merely made it *frequent*, by routing you automatically to whichever tab held your longest recent entry.

**The fix:** one `useLayoutEffect` that calls `window.scrollTo(0, 0)` whenever the view, tab, book, or open voice entry changes. Real routers (React Router et al.) ship this as "scroll restoration" and you inherit it for free; hand-rolled view switching via `useState` means you own it yourself. That's the honest cost of the "no router, just state" choice this app made — worth it for an app this size, but this is one of the bills that comes due.

**Why `useLayoutEffect` and not `useEffect`:** `useEffect` fires *after* the browser paints, so you'd get one visible frame of the page at the wrong scroll position followed by a jump. `useLayoutEffect` runs after the DOM is updated but before paint, so the correction is invisible. Rule of thumb: when an effect's whole job is to fix *where something appears*, it belongs in `useLayoutEffect`; everything else (fetching, subscriptions, logging) belongs in `useEffect`.

---

### 2026-08-07 — "Reading" / "Read": a one-way door

**What changed:** Every book now carries a shelf status. New books start as **Reading**; a "Mark as Read" button in the book's header promotes it to **Read**, and a small pill badge on each book card shows which is which at a glance. There is no way back — by design.

**The interesting constraint is the irreversibility.** Most status flags are toggles; this one is a ratchet. That shapes three decisions:

1. **It asks before it acts.** A one-way action with no undo needs a confirmation, or a mis-tap silently costs you something you can't restore. The book detail page confirms with the book's title in the prompt, the same courtesy the delete-book flow already gets.
2. **The UI doesn't render a lie.** Rather than showing a disabled "Mark as Reading" button on finished books, the button is *replaced* by a static badge. A disabled control still advertises a capability that doesn't exist; removing it says the truth — this state is terminal.
3. **The database is more permissive than the app.** The column is a plain text flag with a `check (reading_status in ('reading','read'))` constraint — it enforces *which values are legal*, not *which transitions are*. Encoding one-way-ness in SQL (a trigger rejecting `read → reading`) would make a future "oops, un-finish this book" feature a migration instead of a UI change. Constrain the values in the datastore, constrain the journey in the interface.

**The subtle one: what "independent" really means.** The requirement said reading status is independent of voice notes, quick notes and Visualize edits. The obvious reading — "don't let note activity change the flag" — was already free. The non-obvious half is the *reverse*: flipping the flag must not act like note activity. The book list is sorted by `last_edited`, and every other write path in this app dutifully bumps that timestamp. If marking a book Read had gone through the usual `updateCurrentBook`, finishing a book you last touched in March would have rocketed it to the top of your shelf. So `updateReadingStatus` is a deliberate exception that writes the column and *nothing else* — and the local-storage branch passes an object with `lastEdited` untouched. Independence is a two-way street, and the second direction is the one you only notice in production.

**A layout micro-decision worth stealing:** the badge and the card's hover-revealed Edit/Delete buttons both want the top-right corner. Instead of shuffling them into a row (where the badge would visibly slide left as the buttons appeared), they're stacked in the same absolute position and cross-fade: the badge fades out exactly as the buttons fade in. Nothing moves. When two things compete for one spot, consider swapping them in place before you reach for a layout that accommodates both.

**Setup note:** this needs `supabase/reading_status.sql` run in the Supabase dashboard. Until it is, the column doesn't exist and marking a book Read will fail (silently, into the console) — while the badge will still cheerfully show "Reading" for everything, because the client falls back to that default when the field is missing.

### 2026-12-01 — AirPods in your ears, iPhone mic on the job

**The bug.** You'd record a note with AirPods in, and the transcript would come back full of café noise. The AirPods were connected, but the iPhone's own mic was doing the recording.

**Why it happened.** `startRecording` asked the browser for `getUserMedia({ audio: true })`, which means "any microphone, you choose." That's like going into a restaurant and saying "whatever's good." iOS Safari usually serves the built-in mic, whatever is plugged in or paired. We never named the mic we wanted, so we got the house default.

**The fix.**
1. `findHeadsetMic()` lists the device's audio inputs (`enumerateDevices`) and picks one whose label looks like a headset (`AirPods`, `Beats`, `Bluetooth`, `headset`, `buds`, `hands-free`).
2. `openMicStream()` asks for that exact mic by `deviceId`. One catch: browsers hide mic names until you've granted permission, so on the first recording of a session the list is anonymous. In that case we open the default mic first, which triggers the permission prompt, then look again. If a headset now shows up and it's not the one we got, we switch to it.
3. While recording, the header now shows the active mic's name (e.g. "AirPods Pro"). If the app falls back to the iPhone mic, you'll see it right away instead of finding out from a messy transcript.

**Trade-offs and pitfalls.**
- *Matching by name is a guess.* A headset whose label doesn't match the regex gets skipped. The visible mic label is the safety net, and a manual mic picker is the natural next step if that happens.
- *Asking by `exact` deviceId can fail* if the AirPods drop out between listing and opening. We catch that and fall back to the default mic, so a missing headset never blocks recording.
- *A Bluetooth mic isn't automatically better.* AirPods' noise cancellation works on what *you hear*, not on what the mic sends. Their mics do filter voice for calls, but Bluetooth narrows the audio for two-way calls, roughly phone-line quality (16 kHz). Whisper downsamples to 16 kHz anyway, so little is lost. Still, in a quiet room the iPhone mic can beat the AirPods. The real gain is the mic sitting next to your mouth in noisy places.
- *Lesson:* when a platform gives you "default" behaviour you can't see, make it visible. One line of UI showing the mic name turned an invisible bug into something you can check at a glance.

### 2026-12-15 — The README finally says what the app is

**What changed.** `README.md` was still the Create React App template: two screens on `npm run eject` and not a word about books. It now opens with a plain-language overview (voice notes, summaries, quick notes, map, timeline), then a stack table, two Mermaid diagrams (one of the architecture, one showing a voice note going from mic to storage), the data model, and a short "run it locally" section. A secrets scan of the full git history came first, before the repo goes in front of an employer. It found nothing to remove.

**Decisions and trade-offs.**
- *Mermaid, not images.* GitHub draws Mermaid code blocks as diagrams, so they live as text next to the code and change in the same commit. The trade-off is less control over the layout than a hand-drawn picture.
- *Stating the limits.* The README says outright that the map and timeline only save when you're signed in, and that summaries need WebGPU. A reader who finds a limit you hid trusts the rest less.
- *Checked against the code, not memory.* The first draft said quick notes get summarized. `summarizeEntry` only runs on voice notes, so the README was corrected. A README that's out of date is worse than no README, because people believe it.
