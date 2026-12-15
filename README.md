# Bookworm

A mobile web app for recording interesting things from the books I'm reading.

- **Voice notes**: speak a takeaway after a reading session and it is transcribed with OpenAI Whisper.
- **Summaries**: each voice note can be condensed into a summary and a title with an LLM (Qwen2.5 via WebLLM).
- **Quick notes**: jot down short text notes, up to 10 words each.
- **Map**: pin places mentioned in a book, found with OpenStreetMap search, with photos from Wikimedia Commons.
- **Timeline**: log a book's events in chronological order.
- **Works offline, syncs when signed in**: notes are kept on the device and move to the cloud after Google sign-in.

Whisper and the LLM both run **inside the browser**, so voice recordings and notes are never sent to an AI API, and there's no per-use cost. The trade-off is a one-time model download on first use, plus WebGPU support for summaries.

## Stack

| Layer | Technology |
|---|---|
| UI | React 19, Tailwind CSS, Lucide icons |
| App shell | Progressive Web App (installable, service worker) |
| Speech to text | OpenAI Whisper (`whisper-tiny.en`) via Transformers.js, in a Web Worker |
| Summarization | Qwen2.5-1.5B-Instruct via WebLLM (WebGPU) |
| Maps | Leaflet + OpenStreetMap tiles, Nominatim place search, Wikimedia Commons photos |
| Storage | IndexedDB when signed out; Supabase (Postgres + row-level security) when signed in |
| Auth | Supabase Auth with Google sign-in |
| Hosting | Vercel |

## Architecture

```mermaid
flowchart LR
    subgraph Device["User's phone (browser)"]
        UI["React app<br/>(src/App.js)"]
        Mic["Microphone"]
        Whisper["Whisper worker<br/>(src/whisperWorker.js)"]
        LLM["WebLLM: Qwen2.5<br/>(src/llmService.js)"]
        DS["Data service<br/>(src/dataService.js)"]
        IDB[("IndexedDB")]
    end

    subgraph Cloud["External services"]
        SB[("Supabase<br/>Postgres + Auth")]
        OSM["OpenStreetMap<br/>tiles + Nominatim"]
        WM["Wikimedia Commons"]
        HF["Model hosting<br/>(first-run download)"]
    end

    Mic --> UI
    UI <--> Whisper
    UI <--> LLM
    UI <--> DS
    DS <-->|signed out| IDB
    DS <-->|signed in| SB
    UI <--> OSM
    UI <--> WM
    HF -.->|model weights, cached| Whisper
    HF -.->|model weights, cached| LLM
```

`src/dataService.js` gives the UI one set of functions (create a book, add a note, and so on) and picks where to store the data: IndexedDB for a signed-out user, Supabase for a signed-in one. On first sign-in, books saved on the device are copied to the cloud.

## Data flow: recording a voice note

```mermaid
sequenceDiagram
    actor U as User
    participant App as React app
    participant W as Whisper (Web Worker)
    participant L as WebLLM (Qwen2.5)
    participant D as Data service
    participant S as IndexedDB / Supabase

    U->>App: Tap mic and speak
    App->>App: Record audio, resample to 16 kHz
    U->>App: Tap stop
    App->>W: Send audio
    W-->>App: Transcript text
    App->>D: Save voice note
    D->>S: Write
    U->>App: Tap "Summarize"
    App->>L: Transcript
    L-->>App: Summary + title
    App->>D: Update voice note
    D->>S: Write
```

## Data model

```
Book           { id, title, author, readingStatus, lastEdited, voiceEntries[], typeEntries[] }
VoiceEntry     { id, title, rawText, summary, timestamp }
TypeEntry      { id, text, timestamp }
Location       { id, bookId, name, lat, lng, description, images[] }   // signed in only
TimelineEvent  { id, bookId, name, year, month?, day?, description }   // signed in only
```

## Running locally

```bash
npm install
cp .env.local.example .env.local   # optional: add Supabase URL + anon key for sign-in and sync
npm start                          # http://localhost:3000
```

Without Supabase settings the app runs in offline-only mode. The microphone needs HTTPS, so test voice recording on a deployed URL (such as a Vercel preview) rather than plain `localhost` on a phone. The SQL for the map and timeline tables is in `supabase/`.

Other scripts: `npm test` runs the tests, and `npm run build` makes a production build in `build/`.
