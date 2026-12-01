import React, { useState, useEffect, useLayoutEffect, useRef, useCallback } from 'react';
import { Mic, Plus, Search, Moon, Sun, Edit2, Trash2, Sparkles, Loader2, Download, LogIn, LogOut, User, Cloud, CloudOff, Menu, X, WifiOff, Globe, Clock, MapPin, Crosshair } from 'lucide-react';
import { MapContainer, TileLayer, Marker, useMap, useMapEvents } from 'react-leaflet';
import L from 'leaflet';
import 'leaflet/dist/leaflet.css';
import { initLLM, generateSummary, generateTitle, isModelLoaded, isModelLoading } from './llmService';
import { AuthProvider, useAuth } from './AuthContext';
import { dataService, migrateLocalToCloud } from './dataService';

// Fix Leaflet's default marker icons (paths break under webpack/CRA)
delete L.Icon.Default.prototype._getIconUrl;
L.Icon.Default.mergeOptions({
  iconRetinaUrl: require('leaflet/dist/images/marker-icon-2x.png'),
  iconUrl: require('leaflet/dist/images/marker-icon.png'),
  shadowUrl: require('leaflet/dist/images/marker-shadow.png'),
});

// Imperatively fly the map to a target [lat, lng] whenever it changes
function MapFlyTo({ target, zoom = 13 }) {
  const map = useMap();
  useEffect(() => {
    if (target) {
      map.flyTo(target, zoom, { duration: 1.2 });
    }
  }, [target, zoom, map]);
  return null;
}

// Headless helper: forwards taps on the map itself (not on markers — those
// fire their own Leaflet handlers) so open UI like the pin sheet can close.
function MapClickHandler({ onMapClick }) {
  useMapEvents({ click: () => onMapClick() });
  return null;
}

// Bottom sheet that can be flicked away: drag down past a threshold and it
// calls onDismiss, tracking the finger while you drag. The gesture only arms
// when the sheet's own scroll is at the top AND the touch moves mostly
// vertically downward, so horizontal carousel swipes and in-sheet scrolling
// keep working untouched.
function DismissibleSheet({ onDismiss, className, style, children }) {
  const [dragY, setDragY] = useState(0);
  const scrollRef = useRef(null);
  const touchStart = useRef(null);
  const dragging = useRef(false);

  const onTouchStart = (e) => {
    dragging.current = false;
    touchStart.current = scrollRef.current && scrollRef.current.scrollTop > 0
      ? null // mid-scroll: let the sheet scroll normally
      : { x: e.touches[0].clientX, y: e.touches[0].clientY };
  };

  const onTouchMove = (e) => {
    if (!touchStart.current) return;
    const dx = e.touches[0].clientX - touchStart.current.x;
    const dy = e.touches[0].clientY - touchStart.current.y;
    if (!dragging.current) {
      if (Math.abs(dx) < 8 && Math.abs(dy) < 8) return; // too small to judge direction yet
      if (Math.abs(dx) > Math.abs(dy) || dy < 0) {
        touchStart.current = null; // horizontal or upward: not a dismiss gesture
        return;
      }
      dragging.current = true;
    }
    setDragY(Math.max(0, dy));
  };

  const onTouchEnd = () => {
    if (dragging.current && dragY > 90) onDismiss();
    setDragY(0);
    dragging.current = false;
    touchStart.current = null;
  };

  return (
    <div className="fixed inset-x-0 bottom-0 z-[1050]">
      <div
        ref={scrollRef}
        className={className}
        style={{
          ...style,
          transform: dragY > 0 ? `translateY(${dragY}px)` : undefined,
          transition: dragY > 0 ? 'none' : 'transform 0.2s ease-out'
        }}
        onTouchStart={onTouchStart}
        onTouchMove={onTouchMove}
        onTouchEnd={onTouchEnd}
      >
        {children}
      </div>
    </div>
  );
}

// Reports whether any saved pin is inside the current viewport, so the map can
// offer a "reorient" button only once you've actually strayed off your pins.
// Re-checks on pan/zoom and whenever the pin list itself changes.
function MapViewportWatcher({ locations, onVisibilityChange }) {
  const map = useMap();
  const check = useCallback(() => {
    if (!locations || locations.length === 0) {
      onVisibilityChange(true); // nothing to reorient to
      return;
    }
    const bounds = map.getBounds();
    onVisibilityChange(locations.some(l => bounds.contains([l.lat, l.lng])));
  }, [locations, map, onVisibilityChange]);

  useMapEvents({ moveend: check, zoomend: check });
  useEffect(() => { check(); }, [check]);
  return null;
}

// Shelf status pill. Books default to 'reading'; 'read' is a one-way finish.
function ReadingStatusBadge({ status, className = '' }) {
  const isRead = status === 'read';
  return (
    <span
      className={`px-2.5 py-1 rounded-full text-xs font-medium border ${
        isRead
          ? 'bg-green-500 bg-opacity-15 text-green-500 border-green-500 border-opacity-40'
          : 'bg-blue-500 bg-opacity-15 text-blue-500 border-blue-500 border-opacity-40'
      } ${className}`}
    >
      {isRead ? 'Read' : 'Reading'}
    </span>
  );
}

// Format a timeline event's date from its parts (handles BC via negative year)
const formatEventDate = (year, month, day) => {
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const yearLabel = year < 0 ? `${Math.abs(year)} BC` : `${year}`;
  if (month && day) return `${day} ${months[month - 1]} ${yearLabel}`;
  if (month) return `${months[month - 1]} ${yearLabel}`;
  return yearLabel;
};

// Order events for the vertical timeline. Oldest year first, so time flows
// top-to-bottom. Duplicate years are fully allowed — each event is its own
// point on the line. Within a single year: dated events (those with a month)
// sit in calendar order; events with no date are grouped together and shown
// newest-created first, so adding a second event to a year that already has
// one drops the new pin at the top of that year rather than the bottom.
const sortTimelineEvents = (events) =>
  [...events].sort((a, b) => {
    if (a.year !== b.year) return a.year - b.year;
    const aDated = a.month != null;
    const bDated = b.month != null;
    if (aDated !== bDated) return aDated ? 1 : -1; // undated events first within the year
    if (!aDated && !bDated) return b.timestamp - a.timestamp; // newest-created first
    return (
      ((a.month ?? 0) - (b.month ?? 0)) ||
      ((a.day ?? 0) - (b.day ?? 0)) ||
      (b.timestamp - a.timestamp)
    );
  });

// Fetch up to `max` photos of a place from Wikimedia Commons (free, keyless,
// CORS-enabled via origin=*). Two passes: photos geotagged near the pin's
// coordinates first (the actual place, like Google Maps), topped up with a
// filename/description text search if the neighborhood is thin on photos.
const CAROUSEL_MAX_IMAGES = 5;
// Matches Bluetooth/headset microphones by their device label (AirPods, Beats, generic headsets)
const HEADSET_MIC_RE = /airpods|beats|bluetooth|headset|headphone|buds|hands-free/i;

const PHOTO_FILE_RE = /\.(jpe?g|png|webp|gif)$/i;

const fetchWikimediaImages = async (name, lat, lng, max = CAROUSEL_MAX_IMAGES) => {
  const collected = [];
  const seen = new Set();

  const collect = (pages) => {
    Object.values(pages || {}).forEach(page => {
      if (collected.length >= max) return;
      const info = page.imageinfo?.[0];
      if (!info) return;
      const title = (page.title || '').replace(/^File:/, '');
      if (!PHOTO_FILE_RE.test(title)) return; // skip SVGs, PDFs, maps, audio
      const url = info.thumburl || info.url;
      if (!url || seen.has(url)) return;
      seen.add(url);
      collected.push({ url, title });
    });
  };

  const commonsQuery = async (generatorParams) => {
    const res = await fetch(
      'https://commons.wikimedia.org/w/api.php?action=query&format=json&origin=*' +
      '&prop=imageinfo&iiprop=url&iiurlwidth=1024' + generatorParams,
      { headers: { Accept: 'application/json' } }
    );
    const json = await res.json();
    collect(json.query?.pages);
  };

  try {
    await commonsQuery(
      `&generator=geosearch&ggscoord=${lat}%7C${lng}&ggsradius=10000&ggslimit=12&ggsnamespace=6`
    );
  } catch (err) {
    console.error('Wikimedia geosearch error:', err);
  }

  if (collected.length < max) {
    try {
      await commonsQuery(
        `&generator=search&gsrsearch=${encodeURIComponent(name)}&gsrnamespace=6&gsrlimit=12`
      );
    } catch (err) {
      console.error('Wikimedia text search error:', err);
    }
  }

  return collected.slice(0, max);
};

// Horizontally swipeable image strip (native scroll-snap — no carousel lib).
// Each slide is 88% wide so the next photo peeks in as a swipe affordance.
function ImageCarousel({ images, loading, darkMode }) {
  const frame = darkMode ? 'bg-gray-800' : 'bg-gray-100';
  if (loading) {
    return (
      <div className={`h-full flex items-center justify-center ${frame} rounded-xl`}>
        <Loader2 size={26} className="animate-spin text-blue-500" />
      </div>
    );
  }
  if (!images || images.length === 0) {
    return (
      <div className={`h-full flex flex-col items-center justify-center gap-2 ${frame} rounded-xl opacity-60`}>
        <MapPin size={22} />
        <p className="text-sm">No photos found for this place</p>
      </div>
    );
  }
  return (
    <div className="h-full flex overflow-x-auto snap-x snap-mandatory gap-2" style={{ WebkitOverflowScrolling: 'touch' }}>
      {images.map((img, i) => (
        <div key={img.url} className={`relative flex-shrink-0 w-[88%] h-full snap-center rounded-xl overflow-hidden ${frame}`}>
          <img
            src={img.url}
            alt={img.title || 'Location photo'}
            className="w-full h-full object-cover"
            loading="lazy"
            draggable={false}
          />
          <span className="absolute bottom-2 right-2 text-[11px] px-2 py-0.5 rounded-full bg-black bg-opacity-60 text-white">
            {i + 1}/{images.length}
          </span>
        </div>
      ))}
    </div>
  );
}

function AppContent() {
  const { user, loading: authLoading, signInWithGoogle, signOut, isConfigured } = useAuth();

  const [darkMode, setDarkMode] = useState(true);
  const [showHeaderMenu, setShowHeaderMenu] = useState(false);
  const [books, setBooks] = useState([]);
  const [currentView, setCurrentView] = useState('list'); // 'list', 'book', 'voiceDetail', 'voiceRecording', 'typeInput'
  const [currentBook, setCurrentBook] = useState(null);
  const [showAddBook, setShowAddBook] = useState(false);
  const [newBookTitle, setNewBookTitle] = useState('');
  const [newBookAuthor, setNewBookAuthor] = useState('');
  const [editingBook, setEditingBook] = useState(null);
  const [editBookTitle, setEditBookTitle] = useState('');
  const [editBookAuthor, setEditBookAuthor] = useState('');
  const [activeTab, setActiveTab] = useState('voice'); // 'voice', 'type', 'visualize'

  // Visualize: Locations (map)
  const [locations, setLocations] = useState([]);
  const [locationsLoading, setLocationsLoading] = useState(false);
  const [showLocationSearch, setShowLocationSearch] = useState(false);
  const [locationQuery, setLocationQuery] = useState('');
  const [locationResults, setLocationResults] = useState([]);
  const [isGeocoding, setIsGeocoding] = useState(false);
  const [pendingLocation, setPendingLocation] = useState(null); // { lat, lng, name, description }
  const [editingLocation, setEditingLocation] = useState(null); // { id, name, description }
  const [flyTarget, setFlyTarget] = useState(null);
  const [isSavingLocation, setIsSavingLocation] = useState(false);
  const [pendingImages, setPendingImages] = useState([]); // carousel for a not-yet-saved location
  const [pendingImagesLoading, setPendingImagesLoading] = useState(false);
  const [viewingLocation, setViewingLocation] = useState(null); // saved pin whose sheet is open
  const [viewingImagesLoading, setViewingImagesLoading] = useState(false);
  const imageFetchSeq = useRef(0); // drops stale image responses if pins change quickly
  const [pinsInView, setPinsInView] = useState(true);
  const geocodeTimer = useRef(null);

  // Visualize tab: previews of the latest saved pin and timeline event
  const [visualPreviews, setVisualPreviews] = useState({ loading: false, location: null, event: null });

  // Visualize: Timeline
  const [timelineEvents, setTimelineEvents] = useState([]);
  const [timelineLoading, setTimelineLoading] = useState(false);
  const [showEventForm, setShowEventForm] = useState(false);
  const [editingEventId, setEditingEventId] = useState(null); // null = adding, id = editing
  const [eventForm, setEventForm] = useState({ year: '', month: '', day: '', name: '', description: '' });
  const [isSavingEvent, setIsSavingEvent] = useState(false);

  // Voice detail view
  const [currentVoiceEntryId, setCurrentVoiceEntryId] = useState(null);

  // Derived: get current voice entry from currentBook (single source of truth)
  const currentVoiceEntry = currentBook?.voiceEntries?.find(e => e.id === currentVoiceEntryId) || null;

  // Voice recording states
  const [isRecording, setIsRecording] = useState(false);
  // Label of the mic the current recording is actually using (e.g. "AirPods Pro"),
  // shown while recording so a silent fallback to the phone mic is visible.
  const [activeMicLabel, setActiveMicLabel] = useState('');
  const [transcript, setTranscript] = useState('');
  const [isTranscribing, setIsTranscribing] = useState(false);
  const [modelLoadProgress, setModelLoadProgress] = useState(null);
  const whisperWorkerRef = useRef(null);
  const mediaRecorderRef = useRef(null);
  const audioChunksRef = useRef([]);
  const shouldTranscribeRef = useRef(true);
  const transcriptScrollRef = useRef(null);
  // Where a transcription result should land: 'new' -> transcript state (voiceRecording view),
  // 'edit' -> editingVoiceText state (resuming a saved note). Always appended for 'edit'.
  const recordingTargetRef = useRef('new');
  const isAppendingRef = useRef(false);

  // Type mode states
  const [newTypeText, setNewTypeText] = useState('');

  // Editing states
  const [editingVoiceText, setEditingVoiceText] = useState('');
  const [editingVoiceTitle, setEditingVoiceTitle] = useState('');
  const [editingTypeId, setEditingTypeId] = useState(null);
  const [isSaving, setIsSaving] = useState(false);

  // LLM states
  const [llmProgress, setLlmProgress] = useState(0);
  const [llmProgressText, setLlmProgressText] = useState('');
  const [showLlmLoadingModal, setShowLlmLoadingModal] = useState(false);
  const [showSummarizePrompt, setShowSummarizePrompt] = useState(false);
  const [pendingVoiceEntry, setPendingVoiceEntry] = useState(null);
  const [isSummarizing, setIsSummarizing] = useState(false);
  const [voiceDetailTab, setVoiceDetailTab] = useState('raw'); // 'raw' or 'summary'

  // Migration states
  const [showMigrationModal, setShowMigrationModal] = useState(false);
  const [migrationProgress, setMigrationProgress] = useState('');
  const [migrationCurrent, setMigrationCurrent] = useState(0);
  const [migrationTotal, setMigrationTotal] = useState(0);

  // Track if migration check has been done for this session
  const migrationChecked = useRef(false);

  // PWA offline status
  const [isOnline, setIsOnline] = useState(navigator.onLine);

  // Every view is a min-h-screen block, so scrolling lives on the window and
  // nothing resets it between views. Opening a book from halfway down the list
  // would otherwise render the book view at that same offset, hiding its header
  // whenever the content is tall enough to allow the scroll. Anchor to the top
  // on any view/tab/entry change. useLayoutEffect (not useEffect) so the reset
  // happens before paint — otherwise you see a frame at the wrong position.
  useLayoutEffect(() => {
    window.scrollTo(0, 0);
  }, [currentView, activeTab, currentBook?.id, currentVoiceEntryId]);

  // Load Visualize card previews whenever the tab is shown on the book view.
  // currentView is a dependency on purpose: coming back from the map or
  // timeline re-runs this, so a pin/event you just added shows up right away.
  useEffect(() => {
    if (activeTab !== 'visualize' || currentView !== 'book') return;
    if (!currentBook || !dataService.isCloudMode(user?.id)) return;
    let cancelled = false;
    setVisualPreviews({ loading: true, location: null, event: null });
    Promise.all([
      dataService.getLocations(currentBook.id, user?.id),
      dataService.getTimelineEvents(currentBook.id, user?.id)
    ]).then(([locs, evs]) => {
      if (cancelled) return;
      setVisualPreviews({
        loading: false,
        // getLocations returns oldest-first, so the last item is the newest pin
        location: locs.length > 0 ? locs[locs.length - 1] : null,
        event: evs.length > 0 ? [...evs].sort((a, b) => b.timestamp - a.timestamp)[0] : null
      });
    });
    return () => { cancelled = true; };
  }, [activeTab, currentView, currentBook, user]);

  useEffect(() => {
    const stored = localStorage.getItem('darkMode');
    // Default to dark mode if not set
    const isDark = stored === null ? true : stored === 'true';
    setDarkMode(isDark);
  }, []);

  useEffect(() => {
    localStorage.setItem('darkMode', darkMode);
  }, [darkMode]);

  // Track online/offline status for PWA
  useEffect(() => {
    const handleOnline = () => setIsOnline(true);
    const handleOffline = () => setIsOnline(false);

    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);

    return () => {
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
    };
  }, []);

  // Load books when user changes
  useEffect(() => {
    if (!authLoading) {
      loadBooks();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user, authLoading]);

  // Check for migration when user logs in
  useEffect(() => {
    if (user && !migrationChecked.current && isConfigured) {
      migrationChecked.current = true;
      checkAndMigrate();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user, isConfigured]);

  // Auto-scroll transcript to bottom when new text arrives
  useEffect(() => {
    if (transcriptScrollRef.current) {
      transcriptScrollRef.current.scrollTop = transcriptScrollRef.current.scrollHeight;
    }
  }, [transcript]);

  // Whisper transcription worker - loaded once, lives for the app's lifetime
  useEffect(() => {
    const worker = new Worker(new URL('./whisperWorker.js', import.meta.url), { type: 'module' });

    worker.onmessage = (event) => {
      const { type } = event.data;
      if (type === 'model-progress') {
        const { progress } = event.data.data;
        if (typeof progress === 'number') setModelLoadProgress(Math.round(progress));
      } else if (type === 'model-ready') {
        setModelLoadProgress(null);
      } else if (type === 'result') {
        setIsTranscribing(false);
        const newText = event.data.text.trim();
        const append = isAppendingRef.current;
        const setter = recordingTargetRef.current === 'edit' ? setEditingVoiceText : setTranscript;
        setter(prev => (append && prev.trim()) ? `${prev.trim()} ${newText}` : newText);
      } else if (type === 'error') {
        setIsTranscribing(false);
        alert(`Transcription failed: ${event.data.error}`);
      }
    };

    whisperWorkerRef.current = worker;
    return () => worker.terminate();
  }, []);

  const checkAndMigrate = async () => {
    setShowMigrationModal(true);
    setMigrationProgress('Checking for local data to migrate...');

    const result = await migrateLocalToCloud(user.id, (message, current, total) => {
      setMigrationProgress(message);
      setMigrationCurrent(current);
      setMigrationTotal(total);
    });

    if (result.skipped) {
      setMigrationProgress('You already have cloud data. Loading...');
    } else if (result.migrated > 0) {
      setMigrationProgress(`Successfully migrated ${result.migrated} book(s)!`);
    } else if (result.migrated === 0) {
      setMigrationProgress('No local data to migrate. Ready to go!');
    }

    // Brief delay to show the message
    await new Promise(resolve => setTimeout(resolve, 1500));
    setShowMigrationModal(false);
    loadBooks();
  };

  const loadBooks = async () => {
    const allBooks = await dataService.getAllBooks(user?.id);
    const sorted = allBooks.sort((a, b) => b.lastEdited - a.lastEdited);
    setBooks(sorted);
  };

  const checkDuplicate = (title, author, excludeId = null) => {
    return books.some(book =>
      book.id !== excludeId &&
      book.title.toLowerCase().trim() === title.toLowerCase().trim() &&
      book.author.toLowerCase().trim() === author.toLowerCase().trim()
    );
  };

  const isCloudMode = dataService.isCloudMode(user?.id);

  const createBook = async () => {
    const title = newBookTitle.trim();
    const author = newBookAuthor.trim();

    if (!title || !author) {
      alert('Please enter both book title and author name');
      return;
    }

    if (checkDuplicate(title, author)) {
      alert('This book and author combination already exists!');
      return;
    }

    const book = await dataService.createBook({ title, author }, user?.id);

    await loadBooks();
    setNewBookTitle('');
    setNewBookAuthor('');
    setShowAddBook(false);
    openBook(book);
  };

  // Land on the tab where the book's most recent entry lives, so opening a
  // book resumes where you left off. Ties (and empty books) fall back to voice.
  const lastEntryTab = (book) => {
    const lastVoice = book.voiceEntries.reduce((m, e) => Math.max(m, e.timestamp), 0);
    const lastType = book.typeEntries.reduce((m, e) => Math.max(m, e.timestamp), 0);
    const lastVisual = book.latestVisual?.timestamp || 0;
    if (lastVisual > lastVoice && lastVisual > lastType) return 'visualize';
    if (lastType > lastVoice) return 'type';
    return 'voice';
  };

  const openBook = (book) => {
    setCurrentBook(book);
    setCurrentView('book');
    setActiveTab(lastEntryTab(book));
  };

  // ---- Visualize: Locations (map) ----
  const loadLocations = async () => {
    if (!currentBook) return;
    setLocationsLoading(true);
    const data = await dataService.getLocations(currentBook.id, user?.id);
    setLocations(data);
    setLocationsLoading(false);
    // Zoom to the most recently created pin (last in the ascending list)
    if (data.length > 0) {
      const last = data[data.length - 1];
      setFlyTarget([last.lat, last.lng]);
    }
  };

  const openMapView = async () => {
    setShowLocationSearch(false);
    setLocationQuery('');
    setLocationResults([]);
    setPendingLocation(null);
    setEditingLocation(null);
    setViewingLocation(null);
    setPendingImages([]);
    setPendingImagesLoading(false);
    setViewingImagesLoading(false);
    setFlyTarget(null);
    setCurrentView('mapView');
    await loadLocations();
  };

  // Debounced geocoding search via OpenStreetMap Nominatim (free, no key)
  const handleLocationQueryChange = (value) => {
    setLocationQuery(value);
    if (geocodeTimer.current) clearTimeout(geocodeTimer.current);
    if (!value.trim()) {
      setLocationResults([]);
      setIsGeocoding(false);
      return;
    }
    setIsGeocoding(true);
    geocodeTimer.current = setTimeout(async () => {
      try {
        const res = await fetch(
          `https://nominatim.openstreetmap.org/search?format=json&limit=5&q=${encodeURIComponent(value)}`,
          { headers: { 'Accept-Language': 'en' } }
        );
        const json = await res.json();
        setLocationResults(json || []);
      } catch (err) {
        console.error('Geocoding error:', err);
        setLocationResults([]);
      } finally {
        setIsGeocoding(false);
      }
    }, 450);
  };

  const chooseLocationResult = (result) => {
    // Short name = first comma-separated part of the display name
    const shortName = (result.display_name || '').split(',')[0].trim();
    const lat = parseFloat(result.lat);
    const lng = parseFloat(result.lon);
    setViewingLocation(null);
    setPendingLocation({ lat, lng, name: shortName, description: '' });
    setFlyTarget([lat, lng]);
    setLocationResults([]);
    setLocationQuery('');
    setShowLocationSearch(false);
    // Fetch the photo carousel for the picked place; the sequence counter
    // discards this response if another place is picked before it lands.
    const seq = ++imageFetchSeq.current;
    setPendingImages([]);
    setPendingImagesLoading(true);
    fetchWikimediaImages(shortName, lat, lng).then(imgs => {
      if (imageFetchSeq.current !== seq) return;
      setPendingImages(imgs);
      setPendingImagesLoading(false);
    });
  };

  const saveLocation = async () => {
    if (!pendingLocation || !pendingLocation.name.trim()) return;
    setIsSavingLocation(true);
    const saved = await dataService.addLocation(
      currentBook.id,
      {
        lat: pendingLocation.lat,
        lng: pendingLocation.lng,
        name: pendingLocation.name.trim(),
        description: pendingLocation.description.trim(),
        images: pendingImages
      },
      user?.id
    );
    setIsSavingLocation(false);
    if (saved) {
      setLocations(prev => [...prev, saved]);
      setFlyTarget([saved.lat, saved.lng]);
    }
    setPendingLocation(null);
    setPendingImages([]);
  };

  // Fly back to the most recently saved pin. A fresh array literal is passed
  // deliberately: MapFlyTo keys off the identity of `target`, so a new array
  // re-triggers the flight even when you reorient to the same pin twice.
  const reorientMap = () => {
    if (locations.length === 0) return;
    const last = locations[locations.length - 1];
    setFlyTarget([last.lat, last.lng]);
  };

  // Open the bottom sheet for a saved pin. Pins saved before the carousel
  // feature have no stored images — fetch them now and backfill Supabase so
  // the next open is instant.
  const openSavedLocation = (loc) => {
    if (pendingLocation) return; // don't fight the save flow
    setViewingLocation(loc);
    setFlyTarget([loc.lat, loc.lng]);
    if (loc.images && loc.images.length > 0) {
      setViewingImagesLoading(false);
      return;
    }
    const seq = ++imageFetchSeq.current;
    setViewingImagesLoading(true);
    fetchWikimediaImages(loc.name, loc.lat, loc.lng).then(imgs => {
      if (imageFetchSeq.current !== seq) return;
      setViewingImagesLoading(false);
      if (imgs.length === 0) return; // nothing found: leave unset so we retry next open
      setViewingLocation(prev => (prev && prev.id === loc.id ? { ...prev, images: imgs } : prev));
      setLocations(prev => prev.map(l => (l.id === loc.id ? { ...l, images: imgs } : l)));
      dataService.updateLocationImages(loc.id, imgs, user?.id);
    });
  };

  const deleteLocation = async (locationId) => {
    await dataService.deleteLocation(locationId, user?.id);
    setLocations(prev => prev.filter(l => l.id !== locationId));
    setViewingLocation(prev => (prev && prev.id === locationId ? null : prev));
  };

  const saveLocationEdit = async () => {
    if (!editingLocation || !editingLocation.name.trim()) return;
    setIsSavingLocation(true);
    const updated = await dataService.updateLocation(
      editingLocation.id,
      { name: editingLocation.name.trim(), description: editingLocation.description.trim() },
      user?.id
    );
    setIsSavingLocation(false);
    if (updated) {
      setLocations(prev => prev.map(l => (l.id === updated.id ? updated : l)));
      setViewingLocation(prev => (prev && prev.id === updated.id ? updated : prev));
    }
    setEditingLocation(null);
  };

  // ---- Visualize: Timeline ----
  const loadTimelineEvents = async () => {
    if (!currentBook) return;
    setTimelineLoading(true);
    const data = await dataService.getTimelineEvents(currentBook.id, user?.id);
    setTimelineEvents(sortTimelineEvents(data));
    setTimelineLoading(false);
  };

  const openTimelineView = async () => {
    setShowEventForm(false);
    setEditingEventId(null);
    setEventForm({ year: '', month: '', day: '', name: '', description: '' });
    setCurrentView('timelineView');
    await loadTimelineEvents();
  };

  const openAddEvent = () => {
    setEditingEventId(null);
    setEventForm({ year: '', month: '', day: '', name: '', description: '' });
    setShowEventForm(true);
  };

  const openEditEvent = (ev) => {
    setEditingEventId(ev.id);
    setEventForm({
      year: String(ev.year),
      month: ev.month != null ? String(ev.month) : '',
      day: ev.day != null ? String(ev.day) : '',
      name: ev.name,
      description: ev.description || ''
    });
    setShowEventForm(true);
  };

  const closeEventForm = () => {
    setShowEventForm(false);
    setEditingEventId(null);
    setEventForm({ year: '', month: '', day: '', name: '', description: '' });
  };

  const saveTimelineEvent = async () => {
    const year = parseInt(eventForm.year, 10);
    if (Number.isNaN(year) || !eventForm.name.trim()) return;
    const month = eventForm.month ? parseInt(eventForm.month, 10) : null;
    const day = eventForm.day ? parseInt(eventForm.day, 10) : null;
    const fields = { year, month, day, name: eventForm.name.trim(), description: eventForm.description.trim() };
    setIsSavingEvent(true);
    if (editingEventId) {
      const updated = await dataService.updateTimelineEvent(editingEventId, fields, user?.id);
      setIsSavingEvent(false);
      if (updated) {
        setTimelineEvents(prev =>
          sortTimelineEvents(prev.map(e => (e.id === updated.id ? updated : e)))
        );
      }
    } else {
      const saved = await dataService.addTimelineEvent(currentBook.id, fields, user?.id);
      setIsSavingEvent(false);
      if (saved) {
        setTimelineEvents(prev => sortTimelineEvents([...prev, saved]));
      }
    }
    closeEventForm();
  };

  const deleteTimelineEvent = async (eventId) => {
    await dataService.deleteTimelineEvent(eventId, user?.id);
    setTimelineEvents(prev => prev.filter(e => e.id !== eventId));
  };

  const openEditBook = (book, e) => {
    e.stopPropagation();
    setEditingBook(book);
    setEditBookTitle(book.title);
    setEditBookAuthor(book.author);
  };

  const saveBookEdit = async () => {
    const title = editBookTitle.trim();
    const author = editBookAuthor.trim();

    if (!title || !author) {
      alert('Please enter both book title and author name');
      return;
    }

    if (checkDuplicate(title, author, editingBook.id)) {
      alert('This book and author combination already exists!');
      return;
    }

    if (isSaving) return;
    setIsSaving(true);
    try {
      if (isCloudMode) {
        await dataService.updateBookInfo(editingBook.id, { title, author }, user.id);
      } else {
        const updated = { ...editingBook, title, author, lastEdited: Date.now() };
        await dataService.saveBook(updated, user?.id);
      }

      await loadBooks();
      // Keep an open book view in sync if you're editing the book you're currently in
      if (currentBook?.id === editingBook.id) {
        setCurrentBook({ ...currentBook, title, author });
      }
      setEditingBook(null);
    } finally {
      setIsSaving(false);
    }
  };

  const openVoiceDetail = (entry) => {
    setCurrentVoiceEntryId(entry.id);
    setEditingVoiceText(entry.rawText);
    setEditingVoiceTitle(entry.title || '');
    setCurrentView('voiceDetail');
    setVoiceDetailTab('raw');
  };

  const saveVoiceDetail = async () => {
    if (!editingVoiceText.trim()) return;

    const title = editingVoiceTitle.trim() || null;

    if (isCloudMode) {
      await dataService.updateVoiceEntry(currentVoiceEntryId, { rawText: editingVoiceText, title }, user.id);
      await loadBooks();
      // Refresh currentBook - currentVoiceEntry will auto-update since it's derived
      const refreshedBooks = await dataService.getAllBooks(user.id);
      const refreshedBook = refreshedBooks.find(b => b.id === currentBook.id);
      if (refreshedBook) {
        setCurrentBook(refreshedBook);
      }
    } else {
      const updated = {
        voiceEntries: currentBook.voiceEntries.map(e =>
          e.id === currentVoiceEntryId
            ? { ...e, rawText: editingVoiceText, title, timestamp: Date.now() }
            : e
        )
      };
      await updateCurrentBook(updated);
    }

    // Return to book view after saving
    setCurrentView('book');
    setCurrentVoiceEntryId(null);
    setVoiceDetailTab('raw');
  };


  const deleteVoiceDetail = async () => {
    if (!window.confirm('Delete this voice note?')) return;

    if (isCloudMode) {
      await dataService.deleteVoiceEntry(currentVoiceEntryId, user.id);
      await loadBooks();
      // Refresh currentBook
      const refreshedBooks = await dataService.getAllBooks(user.id);
      const refreshedBook = refreshedBooks.find(b => b.id === currentBook.id);
      if (refreshedBook) {
        setCurrentBook(refreshedBook);
      }
    } else {
      const updated = {
        voiceEntries: currentBook.voiceEntries.filter(e => e.id !== currentVoiceEntryId)
      };
      await updateCurrentBook(updated);
    }
    setCurrentView('book');
    setCurrentVoiceEntryId(null);
  };

  const exportData = async () => {
    const allBooks = await dataService.getAllBooks(user?.id);

    const exportDataObj = {
      exportDate: new Date().toISOString(),
      totalBooks: allBooks.length,
      books: allBooks.map(book => ({
        id: book.id,
        title: book.title,
        author: book.author,
        createdAt: book.id, // ID is timestamp of creation
        lastEdited: book.lastEdited,
        lastEditedFormatted: formatDate(book.lastEdited),
        readingStatus: book.readingStatus || 'reading',
        voiceEntries: book.voiceEntries.map(entry => ({
          id: entry.id,
          text: entry.rawText,
          createdAt: entry.timestamp,
          createdAtFormatted: formatDate(entry.timestamp)
        })),
        typeEntries: book.typeEntries.map(entry => ({
          id: entry.id,
          text: entry.text,
          createdAt: entry.timestamp,
          createdAtFormatted: formatDate(entry.timestamp)
        }))
      }))
    };

    const blob = new Blob([JSON.stringify(exportDataObj, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `bookworm-backup-${new Date().toISOString().split('T')[0]}.json`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);

    alert('Data exported successfully!');
  };

  const updateCurrentBook = async (updates) => {
    const updated = { ...currentBook, ...updates, lastEdited: Date.now() };
    await dataService.saveBook(updated, user?.id);
    setCurrentBook(updated);
    await loadBooks();
  };

  // Mark a book finished. One-way by design: 'read' is a destination, not a
  // toggle, so we confirm first — there is no undo in the UI. Deliberately
  // preserves lastEdited: the shelf flag is independent of note activity and
  // must not reshuffle a list that's sorted by when you last wrote.
  const markBookAsRead = async () => {
    if (!currentBook || currentBook.readingStatus === 'read') return;
    if (!window.confirm(`Mark "${currentBook.title}" as Read? This can't be undone.`)) return;

    const updated = { ...currentBook, readingStatus: 'read' };
    setCurrentBook(updated);
    if (dataService.isCloudMode(user?.id)) {
      await dataService.updateReadingStatus(currentBook.id, 'read', user?.id);
    } else {
      // Local mode persists the whole book; `updated` keeps lastEdited intact
      await dataService.saveBook(updated, user?.id);
    }
    await loadBooks();
  };

  // Decodes recorded audio to mono 16kHz Float32 samples, the format Whisper expects
  const decodeAudioTo16kMono = async (blob) => {
    const arrayBuffer = await blob.arrayBuffer();
    const audioContext = new (window.AudioContext || window.webkitAudioContext)();
    const decoded = await audioContext.decodeAudioData(arrayBuffer);
    audioContext.close();

    const targetSampleRate = 16000;
    const offlineContext = new OfflineAudioContext(
      1,
      Math.ceil(decoded.duration * targetSampleRate),
      targetSampleRate
    );
    const source = offlineContext.createBufferSource();
    source.buffer = decoded;
    source.connect(offlineContext.destination);
    source.start(0);

    const resampled = await offlineContext.startRendering();
    return resampled.getChannelData(0);
  };

  const transcribeRecording = async () => {
    const blob = new Blob(audioChunksRef.current, { type: 'audio/webm' });
    audioChunksRef.current = [];

    if (blob.size === 0) return;

    setIsTranscribing(true);
    const audioData = await decodeAudioTo16kMono(blob);
    whisperWorkerRef.current.postMessage({ type: 'transcribe', audio: audioData });
  };

  // Finds a Bluetooth/headset mic among the device's audio inputs. Labels are
  // only filled in once mic permission has been granted, so before that this
  // returns null and we fall back to whatever the browser picks.
  const findHeadsetMic = async () => {
    if (!navigator.mediaDevices?.enumerateDevices) return null;
    const devices = await navigator.mediaDevices.enumerateDevices();
    return devices.find(d =>
      d.kind === 'audioinput' &&
      d.deviceId &&
      d.deviceId !== 'default' &&
      d.deviceId !== 'communications' &&
      HEADSET_MIC_RE.test(d.label)
    ) || null;
  };

  // A plain getUserMedia({ audio: true }) lets the browser choose the mic, and
  // iOS Safari usually chooses the built-in one even with AirPods connected.
  // So we ask for the headset mic by deviceId when one is present.
  const openMicStream = async () => {
    const headset = await findHeadsetMic();
    if (headset) {
      try {
        return await navigator.mediaDevices.getUserMedia({ audio: { deviceId: { exact: headset.deviceId } } });
      } catch (err) {
        // Device vanished (AirPods taken out) or deviceId went stale: fall through to default
        console.warn('Headset mic unavailable, using default:', err);
      }
    }

    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    if (headset) return stream; // already tried the headset and it failed

    // First recording in this session: labels were hidden until permission was
    // granted just now. Look again, and switch if the default isn't the headset.
    const lateHeadset = await findHeadsetMic();
    const currentId = stream.getAudioTracks()[0]?.getSettings?.().deviceId;
    if (lateHeadset && lateHeadset.deviceId !== currentId) {
      try {
        const headsetStream = await navigator.mediaDevices.getUserMedia({ audio: { deviceId: { exact: lateHeadset.deviceId } } });
        stream.getTracks().forEach(track => track.stop());
        return headsetStream;
      } catch (err) {
        console.warn('Headset mic unavailable, using default:', err);
      }
    }
    return stream;
  };

  const startRecording = async (target = 'new', append = false) => {
    try {
      const stream = await openMicStream();
      setActiveMicLabel(stream.getAudioTracks()[0]?.label || '');
      audioChunksRef.current = [];
      recordingTargetRef.current = target;
      isAppendingRef.current = append;
      if (target === 'new' && !append) setTranscript('');

      const mediaRecorder = new MediaRecorder(stream);
      mediaRecorder.ondataavailable = (e) => {
        if (e.data.size > 0) audioChunksRef.current.push(e.data);
      };
      mediaRecorder.onstop = () => {
        stream.getTracks().forEach(track => track.stop());
        if (shouldTranscribeRef.current) transcribeRecording();
      };

      mediaRecorderRef.current = mediaRecorder;
      shouldTranscribeRef.current = true;
      mediaRecorder.start();
      setIsRecording(true);
    } catch (err) {
      console.error('Microphone access error:', err);

      if (err.name === 'NotAllowedError') {
        alert('Microphone permission denied. Please:\n\n1. Tap the "AA" icon in Safari address bar\n2. Select "Website Settings"\n3. Enable Microphone\n4. Refresh page and try again');
      } else if (err.name === 'NotFoundError') {
        alert('No microphone found on this device.');
      } else if (err.name === 'NotSupportedError') {
        alert('Microphone access requires HTTPS. Please use the Vercel URL (https://...) instead of localhost.');
      } else {
        alert(`Could not access microphone: ${err.message}\n\nPlease check your device settings.`);
      }
    }
  };

  const stopRecording = () => {
    if (mediaRecorderRef.current && mediaRecorderRef.current.state !== 'inactive') {
      mediaRecorderRef.current.stop();
    }
    setIsRecording(false);
  };

  const saveVoiceEntry = async () => {
    if (!transcript.trim() || isSaving) return;
    setIsSaving(true);

    try {
      const entry = {
        id: Date.now().toString(),
        rawText: transcript,
        timestamp: Date.now(),
        summary: null,
        title: null
      };

      if (isCloudMode) {
        const cloudEntry = await dataService.addVoiceEntry(currentBook.id, entry, user.id);
        if (cloudEntry) {
          entry.id = cloudEntry.id;
          entry.timestamp = cloudEntry.timestamp;
        }
        await loadBooks();
        // Refresh currentBook
        const refreshedBooks = await dataService.getAllBooks(user.id);
        const refreshedBook = refreshedBooks.find(b => b.id === currentBook.id);
        if (refreshedBook) {
          setCurrentBook(refreshedBook);
        }
      } else {
        const updated = {
          voiceEntries: [entry, ...currentBook.voiceEntries]
        };
        await updateCurrentBook(updated);
      }

      setTranscript('');

      // Show summarization prompt
      setPendingVoiceEntry(entry);
      setShowSummarizePrompt(true);

      // Return to book view after saving
      setCurrentView('book');
    } finally {
      setIsSaving(false);
    }
  };


  const deleteVoiceEntry = async (entryId) => {
    if (!window.confirm('Delete this voice note?')) return;

    if (isCloudMode) {
      await dataService.deleteVoiceEntry(entryId, user.id);
      await loadBooks();
      // Refresh currentBook
      const refreshedBooks = await dataService.getAllBooks(user.id);
      const refreshedBook = refreshedBooks.find(b => b.id === currentBook.id);
      if (refreshedBook) {
        setCurrentBook(refreshedBook);
      }
    } else {
      const updated = {
        voiceEntries: currentBook.voiceEntries.filter(e => e.id !== entryId)
      };
      await updateCurrentBook(updated);
    }
  };

  const addTypeEntry = async () => {
    const text = newTypeText.trim();
    if (!text || isSaving) return;

    const wordCount = text.split(/\s+/).length;
    if (wordCount > 10) {
      alert('Maximum 10 words allowed');
      return;
    }

    setIsSaving(true);
    try {
      const entry = {
        id: Date.now().toString(),
        text,
        timestamp: Date.now()
      };

      if (isCloudMode) {
        await dataService.addTypeEntry(currentBook.id, entry, user.id);
        await loadBooks();
        // Refresh currentBook
        const refreshedBooks = await dataService.getAllBooks(user.id);
        const refreshedBook = refreshedBooks.find(b => b.id === currentBook.id);
        if (refreshedBook) {
          setCurrentBook(refreshedBook);
        }
      } else {
        const updated = {
          typeEntries: [entry, ...currentBook.typeEntries]
        };
        await updateCurrentBook(updated);
      }

      setNewTypeText('');

      // Return to book view after saving
      setCurrentView('book');
    } finally {
      setIsSaving(false);
    }
  };

  const startEditType = (entry) => {
    setEditingTypeId(entry.id);
    setNewTypeText(entry.text);
    setCurrentView('typeInput');
  };

  const saveEditType = async () => {
    const text = newTypeText.trim();
    if (!text || isSaving) return;

    const wordCount = text.split(/\s+/).length;
    if (wordCount > 10) {
      alert('Maximum 10 words allowed');
      return;
    }

    setIsSaving(true);
    try {
      if (isCloudMode) {
        await dataService.updateTypeEntry(editingTypeId, { text }, user.id);
        await loadBooks();
        // Refresh currentBook
        const refreshedBooks = await dataService.getAllBooks(user.id);
        const refreshedBook = refreshedBooks.find(b => b.id === currentBook.id);
        if (refreshedBook) {
          setCurrentBook(refreshedBook);
        }
      } else {
        const updated = {
          typeEntries: currentBook.typeEntries.map(e =>
            e.id === editingTypeId
              ? { ...e, text, timestamp: Date.now() }
              : e
          )
        };
        await updateCurrentBook(updated);
      }

      setEditingTypeId(null);
      setNewTypeText('');
      setCurrentView('book');
    } finally {
      setIsSaving(false);
    }
  };


  const deleteTypeEntry = async (entryId) => {
    if (!window.confirm('Delete this quick note?')) return;

    if (isCloudMode) {
      await dataService.deleteTypeEntry(entryId, user.id);
      await loadBooks();
      // Refresh currentBook
      const refreshedBooks = await dataService.getAllBooks(user.id);
      const refreshedBook = refreshedBooks.find(b => b.id === currentBook.id);
      if (refreshedBook) {
        setCurrentBook(refreshedBook);
      }
    } else {
      const updated = {
        typeEntries: currentBook.typeEntries.filter(e => e.id !== entryId)
      };
      await updateCurrentBook(updated);
    }
  };

  const searchGoogle = (text) => {
    window.open(`https://www.google.com/search?q=${encodeURIComponent(text)}`, '_blank');
  };

  // LLM functions
  const loadLLM = async () => {
    if (isModelLoaded() || isModelLoading()) {
      return isModelLoaded();
    }

    setShowLlmLoadingModal(true);
    setLlmProgress(0);

    try {
      await initLLM((progress, text) => {
        setLlmProgress(progress);
        setLlmProgressText(text || '');
      });
      setShowLlmLoadingModal(false);
      localStorage.setItem('llmModelDownloaded', 'true');
      return true;
    } catch (error) {
      console.error('Failed to load LLM:', error);
      setShowLlmLoadingModal(false);
      alert('Failed to load AI model. Please try again.');
      return false;
    }
  };

  const summarizeEntry = async (entry) => {
    if (!isModelLoaded()) {
      const loaded = await loadLLM();
      if (!loaded) return null;
    }

    setIsSummarizing(true);
    try {
      // The engine only supports one generation at a time - running these
      // concurrently via Promise.all fails against the single WebGPU pipeline.
      const summary = await generateSummary(entry.rawText);
      const title = await generateTitle(entry.rawText);

      return { summary, title };
    } catch (error) {
      console.error('Failed to summarize:', error);
      alert(`Failed to generate summary: ${error.message || error}`);
      return null;
    } finally {
      setIsSummarizing(false);
    }
  };

  const handleSummarizeAfterRecording = async (shouldSummarize) => {
    if (!pendingVoiceEntry) return;

    if (shouldSummarize) {
      const result = await summarizeEntry(pendingVoiceEntry);
      if (result) {
        const updatedEntry = {
          ...pendingVoiceEntry,
          summary: result.summary,
          title: result.title
        };

        if (isCloudMode) {
          await dataService.updateVoiceEntry(pendingVoiceEntry.id, {
            summary: result.summary,
            title: result.title
          }, user.id);
          await loadBooks();
          // Refresh currentBook
          const refreshedBooks = await dataService.getAllBooks(user.id);
          const refreshedBook = refreshedBooks.find(b => b.id === currentBook.id);
          if (refreshedBook) {
            setCurrentBook(refreshedBook);
          }
        } else {
          const updated = {
            voiceEntries: currentBook.voiceEntries.map(e =>
              e.id === pendingVoiceEntry.id ? updatedEntry : e
            )
          };
          await updateCurrentBook(updated);
        }
      }
    }

    setShowSummarizePrompt(false);
    setPendingVoiceEntry(null);
  };

  const summarizeCurrentVoiceEntry = async () => {
    if (!currentVoiceEntry) return;

    const result = await summarizeEntry(currentVoiceEntry);
    if (result) {
      if (isCloudMode) {
        await dataService.updateVoiceEntry(currentVoiceEntryId, {
          summary: result.summary,
          title: result.title
        }, user.id);
        await loadBooks();
        // Refresh currentBook - currentVoiceEntry will auto-update since it's derived
        const refreshedBooks = await dataService.getAllBooks(user.id);
        const refreshedBook = refreshedBooks.find(b => b.id === currentBook.id);
        if (refreshedBook) {
          setCurrentBook(refreshedBook);
        }
      } else {
        const updatedEntry = {
          ...currentVoiceEntry,
          summary: result.summary,
          title: result.title
        };
        const updated = {
          voiceEntries: currentBook.voiceEntries.map(e =>
            e.id === currentVoiceEntryId ? updatedEntry : e
          )
        };
        await updateCurrentBook(updated);
      }
    }
  };

  const getLastNote = (book) => {
    const allEntries = [
      ...book.voiceEntries.map(e => ({ text: e.title || e.rawText, time: e.timestamp })),
      ...book.typeEntries.map(e => ({ text: e.text, time: e.timestamp }))
    ].sort((a, b) => b.time - a.time);

    if (allEntries.length === 0) {
      // No notes, but maybe Visualize content: preview the last saved pin/event
      if (book.latestVisual) {
        const prefix = book.latestVisual.kind === 'location' ? '📍' : '🕓';
        return `${prefix} ${book.latestVisual.name}`;
      }
      return 'No notes yet';
    }
    return allEntries[0].text.substring(0, 60) + (allEntries[0].text.length > 60 ? '...' : '');
  };

  const formatDate = (timestamp) => {
    const date = new Date(timestamp);
    return date.toLocaleDateString() + ' ' + date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  };

  const handleDeleteBook = async (bookId, e) => {
    e.stopPropagation();
    if (window.confirm('Delete this book and all its notes?')) {
      await dataService.deleteBook(bookId, user?.id);
      await loadBooks();
    }
  };

  const handleSignIn = async () => {
    const { error } = await signInWithGoogle();
    if (error) {
      console.error('Sign in error:', error);
      alert('Failed to sign in. Please try again.');
    }
  };

  const handleSignOut = async () => {
    const { error } = await signOut();
    if (error) {
      console.error('Sign out error:', error);
    }
    migrationChecked.current = false;
    setBooks([]);
    loadBooks();
  };

  const theme = darkMode
    ? 'bg-gray-900 text-gray-100'
    : 'bg-gray-50 text-gray-900';

  const cardBg = darkMode ? 'bg-gray-800' : 'bg-white';
  const borderColor = darkMode ? 'border-gray-700' : 'border-gray-200';
  const inputBg = darkMode ? 'bg-gray-700 text-gray-100' : 'bg-white text-gray-900';
  const buttonBg = darkMode ? 'bg-blue-600 hover:bg-blue-700' : 'bg-blue-500 hover:bg-blue-600';

  // Auth loading state
  if (authLoading) {
    return (
      <div className={`min-h-screen ${theme} flex items-center justify-center`}>
        <Loader2 size={32} className="animate-spin" />
      </div>
    );
  }

  // Offline Banner Component
  const OfflineBanner = () => !isOnline && (
    <div className="bg-amber-500 text-black px-4 py-2 text-center text-sm font-medium flex items-center justify-center gap-2">
      <WifiOff size={16} />
      You're offline. Changes will sync when you reconnect.
    </div>
  );

  // List View
  if (currentView === 'list') {
    return (
      <div className={`min-h-screen ${theme} transition-colors`}>
        <OfflineBanner />
        <div className="max-w-4xl mx-auto p-6">
          {/* Header */}
          <div className="flex justify-between items-center mb-8">
            <div className="flex items-center gap-3">
              <h1 className="text-3xl font-bold">Bookworm</h1>
              {/* Cloud status indicator */}
              {isConfigured && (
                <div className={`flex items-center gap-1.5 px-2 py-1 rounded-full text-xs ${
                  isCloudMode
                    ? 'bg-green-500/20 text-green-500'
                    : 'bg-gray-500/20 text-gray-500'
                }`}>
                  {isCloudMode ? <Cloud size={14} /> : <CloudOff size={14} />}
                  {isCloudMode ? 'Synced' : 'Local'}
                </div>
              )}
            </div>
            <div className="flex gap-3 items-center">
              <button
                onClick={() => setShowAddBook(true)}
                className={`${buttonBg} text-white px-4 py-2 rounded-lg flex items-center gap-2`}
              >
                <Plus size={20} />
                <span className="hidden sm:inline">Add Book</span>
              </button>
              {/* Header Menu Button */}
              <div className="relative">
                <button
                  onClick={() => setShowHeaderMenu(!showHeaderMenu)}
                  className={`p-3 rounded-full ${cardBg} border ${borderColor}`}
                >
                  {showHeaderMenu ? <X size={20} /> : <Menu size={20} />}
                </button>
                {/* Header Dropdown */}
                {showHeaderMenu && (
                  <>
                    <div
                      className="fixed inset-0 z-40"
                      onClick={() => setShowHeaderMenu(false)}
                    />
                    <div className={`absolute right-0 mt-2 w-64 ${cardBg} border ${borderColor} rounded-lg shadow-lg z-50 overflow-hidden`}>
                      {/* User info section */}
                      {isConfigured && user && (
                        <div className={`px-4 py-3 border-b ${borderColor}`}>
                          <div className="flex items-center gap-3">
                            {user.user_metadata?.avatar_url ? (
                              <img
                                src={user.user_metadata.avatar_url}
                                alt="Avatar"
                                className="w-10 h-10 rounded-full"
                              />
                            ) : (
                              <div className={`w-10 h-10 rounded-full ${darkMode ? 'bg-gray-700' : 'bg-gray-200'} flex items-center justify-center`}>
                                <User size={20} className="opacity-70" />
                              </div>
                            )}
                            <div className="flex-1 min-w-0">
                              <p className="text-sm font-medium truncate">{user.user_metadata?.full_name || 'User'}</p>
                              <p className="text-xs opacity-60 truncate">{user.email}</p>
                            </div>
                          </div>
                        </div>
                      )}
                      {/* Menu items */}
                      <div className="py-2">
                        {/* Theme toggle */}
                        <button
                          onClick={() => {
                            setDarkMode(!darkMode);
                            setShowHeaderMenu(false);
                          }}
                          className={`w-full px-4 py-3 flex items-center gap-3 hover:${darkMode ? 'bg-gray-700' : 'bg-gray-100'} transition-colors`}
                        >
                          {darkMode ? <Sun size={18} /> : <Moon size={18} />}
                          <span>{darkMode ? 'Light Mode' : 'Dark Mode'}</span>
                        </button>
                        {/* Export */}
                        <button
                          onClick={() => {
                            exportData();
                            setShowHeaderMenu(false);
                          }}
                          className={`w-full px-4 py-3 flex items-center gap-3 hover:${darkMode ? 'bg-gray-700' : 'bg-gray-100'} transition-colors`}
                        >
                          <Download size={18} />
                          <span>Export Data</span>
                        </button>
                        {/* Sign in/out */}
                        {isConfigured && (
                          user ? (
                            <button
                              onClick={() => {
                                handleSignOut();
                                setShowHeaderMenu(false);
                              }}
                              className={`w-full px-4 py-3 flex items-center gap-3 hover:${darkMode ? 'bg-gray-700' : 'bg-gray-100'} transition-colors text-red-500`}
                            >
                              <LogOut size={18} />
                              <span>Sign Out</span>
                            </button>
                          ) : (
                            <button
                              onClick={() => {
                                handleSignIn();
                                setShowHeaderMenu(false);
                              }}
                              className={`w-full px-4 py-3 flex items-center gap-3 hover:${darkMode ? 'bg-gray-700' : 'bg-gray-100'} transition-colors`}
                            >
                              <LogIn size={18} />
                              <span>Sign in with Google</span>
                            </button>
                          )
                        )}
                      </div>
                    </div>
                  </>
                )}
              </div>
            </div>
          </div>

          {/* Books Grid */}
          <div className="grid gap-4">
            {books.map(book => (
              <div
                key={book.id}
                onClick={() => openBook(book)}
                className={`${cardBg} border ${borderColor} rounded-lg p-6 cursor-pointer hover:shadow-lg transition-shadow relative group`}
              >
                {/* Status badge and the hover actions share the top-right
                    corner: the badge fades out exactly as the buttons fade in,
                    so neither overlaps nor shifts the other's position. */}
                <ReadingStatusBadge
                  status={book.readingStatus}
                  className="absolute top-4 right-4 group-hover:opacity-0 transition-opacity"
                />
                <div className="absolute top-4 right-4 flex gap-1 opacity-0 group-hover:opacity-100 transition-opacity">
                  <button
                    onClick={(e) => openEditBook(book, e)}
                    className="p-2 rounded-lg hover:bg-blue-500 hover:text-white transition-colors"
                  >
                    <Edit2 size={18} />
                  </button>
                  <button
                    onClick={(e) => handleDeleteBook(book.id, e)}
                    className="p-2 rounded-lg hover:bg-red-500 hover:text-white transition-colors"
                  >
                    <Trash2 size={18} />
                  </button>
                </div>
                <h2 className="text-xl font-semibold mb-1 pr-24">{book.title}</h2>
                <p className="text-sm opacity-70 mb-2">by {book.author}</p>
                <p className="text-sm opacity-60 mb-3">{formatDate(book.lastEdited)}</p>
                <p className="text-sm opacity-80">{getLastNote(book)}</p>
              </div>
            ))}

            {books.length === 0 && (
              <div className="text-center py-12 opacity-60">
                <p>No books yet. Click "Add Book" to get started!</p>
              </div>
            )}
          </div>
        </div>

        {/* Add Book Modal */}
        {showAddBook && (
          <div className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center p-4 z-50">
            <div className={`${cardBg} rounded-lg p-6 w-full max-w-md`}>
              <h2 className="text-xl font-semibold mb-4">Add New Book</h2>
              <input
                type="text"
                value={newBookTitle}
                onChange={(e) => setNewBookTitle(e.target.value)}
                placeholder="Book title"
                className={`w-full px-4 py-3 rounded-lg border ${borderColor} ${inputBg} mb-3`}
                autoFocus
              />
              <input
                type="text"
                value={newBookAuthor}
                onChange={(e) => setNewBookAuthor(e.target.value)}
                placeholder="Author name"
                className={`w-full px-4 py-3 rounded-lg border ${borderColor} ${inputBg} mb-4`}
                onKeyPress={(e) => e.key === 'Enter' && createBook()}
              />
              <div className="flex gap-3">
                <button
                  onClick={() => {
                    setShowAddBook(false);
                    setNewBookTitle('');
                    setNewBookAuthor('');
                  }}
                  className={`flex-1 px-4 py-2 rounded-lg border ${borderColor}`}
                >
                  Cancel
                </button>
                <button
                  onClick={createBook}
                  className={`flex-1 ${buttonBg} text-white px-4 py-2 rounded-lg`}
                >
                  Create
                </button>
              </div>
            </div>
          </div>
        )}

        {/* Edit Book Modal */}
        {editingBook && (
          <div className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center p-4 z-50">
            <div className={`${cardBg} rounded-lg p-6 w-full max-w-md`}>
              <h2 className="text-xl font-semibold mb-4">Edit Book</h2>
              <input
                type="text"
                value={editBookTitle}
                onChange={(e) => setEditBookTitle(e.target.value)}
                placeholder="Book title"
                className={`w-full px-4 py-3 rounded-lg border ${borderColor} ${inputBg} mb-3`}
                autoFocus
              />
              <input
                type="text"
                value={editBookAuthor}
                onChange={(e) => setEditBookAuthor(e.target.value)}
                placeholder="Author name"
                className={`w-full px-4 py-3 rounded-lg border ${borderColor} ${inputBg} mb-4`}
                onKeyPress={(e) => e.key === 'Enter' && saveBookEdit()}
              />
              <div className="flex gap-3">
                <button
                  onClick={() => setEditingBook(null)}
                  disabled={isSaving}
                  className={`flex-1 px-4 py-2 rounded-lg border ${borderColor} disabled:opacity-50`}
                >
                  Cancel
                </button>
                <button
                  onClick={saveBookEdit}
                  disabled={isSaving}
                  className={`flex-1 ${buttonBg} text-white px-4 py-2 rounded-lg disabled:opacity-50`}
                >
                  {isSaving ? 'Saving...' : 'Save'}
                </button>
              </div>
            </div>
          </div>
        )}

        {/* Migration Modal */}
        {showMigrationModal && (
          <div className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center p-4 z-50">
            <div className={`${cardBg} rounded-lg p-6 w-full max-w-md`}>
              <div className="flex items-center gap-3 mb-4">
                <Cloud size={24} className="text-blue-500" />
                <h2 className="text-xl font-semibold">Setting Up Cloud Sync</h2>
              </div>
              <p className="text-sm opacity-70 mb-4">{migrationProgress}</p>
              {migrationTotal > 0 && (
                <div className="w-full bg-gray-200 rounded-full h-3 mb-2">
                  <div
                    className="bg-blue-500 h-3 rounded-full transition-all duration-300"
                    style={{ width: `${(migrationCurrent / migrationTotal) * 100}%` }}
                  />
                </div>
              )}
              <div className="flex items-center justify-center gap-3">
                <Loader2 size={20} className="animate-spin text-blue-500" />
                <span className="text-sm opacity-60">Please wait...</span>
              </div>
            </div>
          </div>
        )}
      </div>
    );
  }

  // Voice Recording View - Full screen blank page
  if (currentView === 'voiceRecording') {
    return (
      <div className={`min-h-screen ${theme} transition-colors flex flex-col`}>
        <OfflineBanner />
        <div className="max-w-4xl mx-auto p-6 w-full flex flex-col flex-1 min-h-0">
          {/* Header */}
          <div className="flex items-center justify-between mb-8">
            <button
              onClick={() => {
                shouldTranscribeRef.current = false;
                stopRecording();
                setTranscript('');
                setIsTranscribing(false);
                setCurrentView('book');
              }}
              className="text-lg opacity-70 hover:opacity-100"
            >
              Close
            </button>
            <div className="flex items-center gap-3">
              {isRecording ? (
                <>
                  <Mic size={20} className="text-blue-500" />
                  <div className="flex items-center gap-2">
                    <div className="w-2 h-2 bg-red-500 rounded-full animate-pulse"></div>
                    <span className="text-sm font-medium text-red-500">Recording</span>
                  </div>
                  {activeMicLabel && (
                    <span className="text-xs opacity-60 truncate max-w-[8rem]">{activeMicLabel}</span>
                  )}
                </>
              ) : isTranscribing ? (
                <div className="flex items-center gap-2">
                  <Loader2 size={18} className="animate-spin text-blue-500" />
                  <span className="text-sm font-medium text-blue-500">
                    {modelLoadProgress !== null ? `Loading model... ${modelLoadProgress}%` : 'Transcribing...'}
                  </span>
                </div>
              ) : (
                <Mic size={20} className="opacity-50" />
              )}
            </div>
            <button
              onClick={saveVoiceEntry}
              disabled={!transcript.trim() || isTranscribing || isSaving}
              className={`text-lg font-medium ${
                transcript.trim() && !isTranscribing && !isSaving
                  ? 'text-green-500 hover:text-green-400'
                  : 'opacity-30 cursor-not-allowed'
              }`}
            >
              {isSaving ? 'Saving...' : 'Save'}
            </button>
          </div>

          {/* Main Content Area - fills remaining screen height */}
          <textarea
            ref={transcriptScrollRef}
            value={transcript}
            onChange={(e) => setTranscript(e.target.value)}
            placeholder={isTranscribing ? 'Transcribing your recording...' : 'Tap the microphone to start recording...'}
            className={`w-full flex-1 min-h-0 ${inputBg} border-0 text-xl leading-relaxed resize-none focus:outline-none focus:ring-0 pb-24`}
            style={{
              background: 'transparent',
              fontFamily: 'inherit'
            }}
          />
        </div>

        {/* Recording Controls - Fixed at bottom */}
        <div className="fixed bottom-8 left-0 right-0 px-6">
          <div className="max-w-4xl mx-auto flex justify-center gap-3">
            {isRecording ? (
              <button
                onClick={stopRecording}
                className="bg-red-500 hover:bg-red-600 text-white px-8 py-4 rounded-full shadow-lg transition-all font-medium"
              >
                Stop Recording
              </button>
            ) : isTranscribing ? (
              <button
                disabled
                className="bg-blue-500 text-white p-6 rounded-full shadow-lg opacity-50 cursor-not-allowed"
              >
                <Loader2 size={32} className="animate-spin" />
              </button>
            ) : transcript.trim() ? (
              <>
                <button
                  onClick={() => startRecording('new', true)}
                  className={`${buttonBg} text-white px-6 py-4 rounded-full shadow-lg transition-all font-medium flex items-center justify-center gap-2`}
                >
                  <Mic size={20} />
                  Resume
                </button>
                <button
                  onClick={() => startRecording('new', false)}
                  className={`${cardBg} border ${borderColor} px-6 py-4 rounded-full shadow-lg transition-all font-medium flex items-center justify-center gap-2`}
                >
                  <Mic size={20} />
                  New Recording
                </button>
              </>
            ) : (
              <button
                onClick={() => startRecording('new', false)}
                className="bg-blue-500 hover:bg-blue-600 text-white p-6 rounded-full shadow-lg transition-all"
              >
                <Mic size={32} />
              </button>
            )}
          </div>
        </div>
      </div>
    );
  }

  // Type Input View - Full screen blank page
  if (currentView === 'typeInput') {
    const wordCount = newTypeText.trim() ? newTypeText.trim().split(/\s+/).length : 0;
    const wordsRemaining = 10 - wordCount;
    const isOverLimit = wordCount > 10;
    const isEditMode = editingTypeId !== null;

    return (
      <div className={`min-h-screen ${theme} transition-colors`}>
        <OfflineBanner />
        <div className="max-w-4xl mx-auto p-6">
          {/* Header */}
          <div className="flex items-center justify-between mb-8">
            <button
              onClick={() => {
                setNewTypeText('');
                setEditingTypeId(null);
                setCurrentView('book');
              }}
              className="text-lg opacity-70 hover:opacity-100"
            >
              Close
            </button>
            <div className="flex items-center gap-2">
              <span className={`text-sm font-medium ${
                isOverLimit ? 'text-red-500' : wordsRemaining <= 3 ? 'text-amber-500' : 'text-red-400'
              }`}>
                {wordsRemaining} word{wordsRemaining !== 1 ? 's' : ''} remaining
              </span>
            </div>
            <button
              onClick={isEditMode ? saveEditType : addTypeEntry}
              disabled={!newTypeText.trim() || isOverLimit || isSaving}
              className={`text-lg font-medium ${
                newTypeText.trim() && !isOverLimit && !isSaving
                  ? 'text-green-500 hover:text-green-400'
                  : 'opacity-30 cursor-not-allowed'
              }`}
            >
              {isSaving ? 'Saving...' : 'Save'}
            </button>
          </div>

          {/* Main Content Area */}
          <div className="min-h-[70vh]">
            <textarea
              value={newTypeText}
              onChange={(e) => setNewTypeText(e.target.value)}
              placeholder="Type your quick note (max 10 words)..."
              className={`w-full h-full min-h-[70vh] ${inputBg} border-0 text-xl leading-relaxed resize-none focus:outline-none focus:ring-0`}
              style={{
                background: 'transparent',
                fontFamily: 'inherit'
              }}
              autoFocus
            />
          </div>

          {/* Word limit warning */}
          {isOverLimit && (
            <div className="fixed bottom-8 left-0 right-0 px-6">
              <div className="max-w-4xl mx-auto">
                <div className="bg-red-500 text-white px-6 py-3 rounded-lg text-center font-medium shadow-lg">
                  Exceeded word limit. Please reduce to 10 words or less.
                </div>
              </div>
            </div>
          )}
        </div>
      </div>
    );
  }

  // Voice Detail View
  if (currentView === 'voiceDetail') {
    return (
      <div className={`min-h-screen ${theme} transition-colors flex flex-col`}>
        <OfflineBanner />
        <div className="max-w-4xl mx-auto p-6 w-full flex flex-col flex-1 min-h-0">
          {/* Header */}
          <div className="flex items-center justify-between mb-8">
            <button
              onClick={() => {
                shouldTranscribeRef.current = false;
                stopRecording();
                setIsTranscribing(false);
                setEditingVoiceText(currentVoiceEntry.rawText);
                setEditingVoiceTitle(currentVoiceEntry.title || '');
                setCurrentView('book');
                setCurrentVoiceEntryId(null);
                setVoiceDetailTab('raw');
              }}
              className="text-lg opacity-70 hover:opacity-100"
            >
              Close
            </button>
            <div className="flex items-center gap-2">
              <button
                onClick={deleteVoiceDetail}
                className="p-2 rounded-lg hover:bg-red-500 hover:text-white transition-colors"
              >
                <Trash2 size={18} />
              </button>
            </div>
            <button
              onClick={async () => {
                await saveVoiceDetail();
              }}
              disabled={!editingVoiceText.trim()}
              className={`text-lg font-medium ${
                editingVoiceText.trim()
                  ? 'text-green-500 hover:text-green-400'
                  : 'opacity-30 cursor-not-allowed'
              }`}
            >
              Save
            </button>
          </div>

          {/* Tabs for Raw/Summary */}
          <div className="flex gap-2 mb-6">
            <button
              onClick={() => setVoiceDetailTab('raw')}
              className={`flex-1 py-3 rounded-lg font-medium transition-colors ${
                voiceDetailTab === 'raw'
                  ? `${buttonBg} text-white`
                  : `${cardBg} border ${borderColor}`
              }`}
            >
              Edit
            </button>
            <button
              onClick={() => setVoiceDetailTab('summary')}
              className={`flex-1 py-3 rounded-lg font-medium transition-colors flex items-center justify-center gap-2 ${
                voiceDetailTab === 'summary'
                  ? `${buttonBg} text-white`
                  : `${cardBg} border ${borderColor}`
              }`}
            >
              <Sparkles size={18} />
              AI Summary
            </button>
          </div>

          {voiceDetailTab === 'raw' ? (
            // Raw Transcript Tab - Always editable, fills remaining screen height
            <div className="flex flex-col flex-1 min-h-0">
              <input
                type="text"
                value={editingVoiceTitle}
                onChange={(e) => setEditingVoiceTitle(e.target.value)}
                placeholder="Add a title (optional)..."
                className={`w-full ${inputBg} border-0 border-b ${borderColor} text-lg font-semibold pb-3 mb-4 focus:outline-none focus:ring-0`}
                style={{
                  background: 'transparent',
                  fontFamily: 'inherit'
                }}
              />
              <textarea
                value={editingVoiceText}
                onChange={(e) => setEditingVoiceText(e.target.value)}
                placeholder="Edit your voice note..."
                className={`w-full flex-1 min-h-0 ${inputBg} border-0 text-xl leading-relaxed resize-none focus:outline-none focus:ring-0 pb-24`}
                style={{
                  background: 'transparent',
                  fontFamily: 'inherit'
                }}
              />
            </div>
          ) : (
            // AI Summary Tab
            <div className={`${cardBg} border ${borderColor} rounded-lg p-6`}>
              {currentVoiceEntry.summary ? (
                <div>
                  <div className="whitespace-pre-wrap text-base leading-relaxed mb-6">
                    {currentVoiceEntry.summary}
                  </div>
                  <button
                    onClick={summarizeCurrentVoiceEntry}
                    disabled={isSummarizing}
                    className={`w-full ${buttonBg} text-white px-4 py-3 rounded-lg flex items-center justify-center gap-2 disabled:opacity-50`}
                  >
                    {isSummarizing ? (
                      <>
                        <Loader2 size={20} className="animate-spin" />
                        Regenerating...
                      </>
                    ) : (
                      <>
                        <Sparkles size={20} />
                        Regenerate Summary
                      </>
                    )}
                  </button>
                </div>
              ) : (
                <div className="text-center py-12">
                  <Sparkles size={48} className="mx-auto mb-4 opacity-30" />
                  <p className="opacity-60 mb-6">No AI summary generated yet</p>
                  <button
                    onClick={summarizeCurrentVoiceEntry}
                    disabled={isSummarizing}
                    className={`${buttonBg} text-white px-6 py-3 rounded-lg flex items-center justify-center gap-2 mx-auto disabled:opacity-50`}
                  >
                    {isSummarizing ? (
                      <>
                        <Loader2 size={20} className="animate-spin" />
                        Generating Summary...
                      </>
                    ) : (
                      <>
                        <Sparkles size={20} />
                        Generate Summary
                      </>
                    )}
                  </button>
                </div>
              )}
            </div>
          )}
        </div>

        {/* Resume Recording Controls - Fixed at bottom, only in the raw/edit tab */}
        {voiceDetailTab === 'raw' && (
          <div className="fixed bottom-8 left-0 right-0 px-6">
            <div className="max-w-4xl mx-auto flex justify-center items-center gap-3">
              {isRecording ? (
                <>
                  <div className="flex items-center gap-2">
                    <div className="w-2 h-2 bg-red-500 rounded-full animate-pulse"></div>
                    <span className="text-sm font-medium text-red-500">Recording</span>
                    {activeMicLabel && (
                      <span className="text-xs opacity-60 truncate max-w-[8rem]">· {activeMicLabel}</span>
                    )}
                  </div>
                  <button
                    onClick={stopRecording}
                    className="bg-red-500 hover:bg-red-600 text-white px-8 py-4 rounded-full shadow-lg transition-all font-medium"
                  >
                    Stop Recording
                  </button>
                </>
              ) : isTranscribing ? (
                <div className={`${cardBg} border ${borderColor} rounded-full px-6 py-4 shadow-lg flex items-center gap-2`}>
                  <Loader2 size={20} className="animate-spin text-blue-500" />
                  <span className="text-sm font-medium">
                    {modelLoadProgress !== null ? `Loading model... ${modelLoadProgress}%` : 'Transcribing...'}
                  </span>
                </div>
              ) : (
                <button
                  onClick={() => startRecording('edit', true)}
                  className={`${buttonBg} text-white px-6 py-4 rounded-full shadow-lg transition-all font-medium flex items-center justify-center gap-2`}
                >
                  <Mic size={20} />
                  Resume Recording
                </button>
              )}
            </div>
          </div>
        )}

        {/* LLM Loading Modal */}
        {showLlmLoadingModal && (
          <div className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center p-4 z-50">
            <div className={`${cardBg} rounded-lg p-6 w-full max-w-md`}>
              <div className="flex items-center gap-3 mb-4">
                <Download size={24} className="text-blue-500" />
                <h2 className="text-xl font-semibold">Loading AI Model</h2>
              </div>
              <p className="text-sm opacity-70 mb-4">
                Downloading AI model (~500MB). This only happens once and will be cached for future use.
              </p>
              <div className="w-full bg-gray-200 rounded-full h-3 mb-2">
                <div
                  className="bg-blue-500 h-3 rounded-full transition-all duration-300"
                  style={{ width: `${llmProgress}%` }}
                />
              </div>
              <p className="text-sm opacity-60 text-center">{llmProgress}%</p>
              {llmProgressText && (
                <p className="text-xs opacity-50 text-center mt-1 truncate">{llmProgressText}</p>
              )}
            </div>
          </div>
        )}
      </div>
    );
  }

  // Map View (Locations)
  if (currentView === 'mapView') {
    return (
      <div
        className={`${theme} transition-colors flex flex-col`}
        style={{ height: 'calc(100vh - env(safe-area-inset-top) - env(safe-area-inset-bottom))' }}
      >
        <OfflineBanner />
        {/* Header */}
        <div className={`flex items-center gap-4 px-4 py-3 border-b ${borderColor} z-[1000]`}>
          <button
            onClick={() => setCurrentView('book')}
            className={`px-4 py-2 rounded-lg border ${borderColor}`}
          >
            ← Back
          </button>
          <div className="flex-1">
            <h1 className="text-xl font-bold flex items-center gap-2">
              <Globe size={20} /> Locations
            </h1>
            <p className="text-xs opacity-70">{currentBook.title}</p>
          </div>
        </div>

        {/* Map */}
        <div className="flex-1 relative min-h-0">
          {locationsLoading && (
            <div className="absolute inset-0 flex items-center justify-center z-[500] pointer-events-none">
              <Loader2 size={28} className="animate-spin text-blue-500" />
            </div>
          )}
          <MapContainer
            center={[20, 0]}
            zoom={2}
            scrollWheelZoom={true}
            style={{ height: '100%', width: '100%' }}
          >
            <TileLayer
              attribution='&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors'
              url="https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png"
            />
            <MapFlyTo target={flyTarget} />
            <MapViewportWatcher locations={locations} onVisibilityChange={setPinsInView} />
            <MapClickHandler onMapClick={() => setViewingLocation(null)} />
            {locations.map(loc => (
              <Marker
                key={loc.id}
                position={[loc.lat, loc.lng]}
                eventHandlers={{ click: () => openSavedLocation(loc) }}
              />
            ))}
          </MapContainer>

          {/* Search bar overlay */}
          {showLocationSearch && (
            <div className="absolute top-4 left-1/2 -translate-x-1/2 w-[90%] max-w-md z-[1000]">
              <div className={`${cardBg} border ${borderColor} rounded-lg shadow-lg overflow-hidden`}>
                <div className="flex items-center gap-2 px-3 py-2">
                  <Search size={18} className="opacity-50" />
                  <input
                    autoFocus
                    type="text"
                    value={locationQuery}
                    onChange={(e) => handleLocationQueryChange(e.target.value)}
                    placeholder="Search for a place..."
                    className={`flex-1 bg-transparent outline-none ${darkMode ? 'text-gray-100 placeholder-gray-400' : 'text-gray-900'}`}
                  />
                  {isGeocoding && <Loader2 size={16} className="animate-spin opacity-60" />}
                  <button onClick={() => { setShowLocationSearch(false); setLocationQuery(''); setLocationResults([]); }}>
                    <X size={18} className="opacity-60 hover:opacity-100" />
                  </button>
                </div>
                {locationResults.length > 0 && (
                  <div className={`border-t ${borderColor} max-h-64 overflow-y-auto`}>
                    {locationResults.map(r => (
                      <button
                        key={r.place_id}
                        onClick={() => chooseLocationResult(r)}
                        className={`w-full text-left px-3 py-2 text-sm hover:bg-blue-500 hover:text-white transition-colors flex items-start gap-2 border-t ${borderColor} first:border-t-0`}
                      >
                        <MapPin size={16} className="mt-0.5 flex-shrink-0" />
                        <span>{r.display_name}</span>
                      </button>
                    ))}
                  </div>
                )}
              </div>
            </div>
          )}

          {/* Floating actions: reorient (only when your pins are off-screen) above add */}
          {!showLocationSearch && !pendingLocation && !viewingLocation && (
            <div className="absolute bottom-6 right-6 z-[1000] flex flex-col items-center gap-3">
              {locations.length > 0 && !pinsInView && (
                <button
                  onClick={reorientMap}
                  className={`${cardBg} border ${borderColor} w-12 h-12 rounded-full shadow-lg flex items-center justify-center text-blue-500`}
                  aria-label="Back to last saved pin"
                  title="Back to last saved pin"
                >
                  <Crosshair size={22} />
                </button>
              )}
              <button
                onClick={() => setShowLocationSearch(true)}
                className={`${buttonBg} text-white w-14 h-14 rounded-full shadow-lg flex items-center justify-center`}
                aria-label="Add location"
              >
                <Plus size={28} />
              </button>
            </div>
          )}
        </div>

        {/* Bottom sheet: photo carousel + save form for a picked (unsaved) place */}
        {pendingLocation && (
          <div className="fixed inset-x-0 bottom-0 z-[1050]">
            <div
              className={`${cardBg} rounded-t-2xl shadow-2xl border-t ${borderColor} max-h-[85vh] overflow-y-auto`}
              style={{ paddingBottom: 'env(safe-area-inset-bottom)' }}
            >
              <div className="w-10 h-1 rounded-full bg-gray-400 opacity-50 mx-auto mt-2" />
              <div className="p-4">
                <div className="flex items-center gap-2 mb-3">
                  <MapPin size={20} className="text-blue-500" />
                  <h2 className="text-lg font-semibold flex-1">Save location</h2>
                  <button onClick={() => { setPendingLocation(null); setPendingImages([]); }}>
                    <X size={20} className="opacity-60 hover:opacity-100" />
                  </button>
                </div>
                <div className="h-[40vh] mb-4">
                  <ImageCarousel images={pendingImages} loading={pendingImagesLoading} darkMode={darkMode} />
                </div>
                <label className="block text-sm opacity-70 mb-1">Location name</label>
                <input
                  type="text"
                  value={pendingLocation.name}
                  onChange={(e) => setPendingLocation({ ...pendingLocation, name: e.target.value })}
                  className={`w-full px-3 py-2 rounded-lg border ${borderColor} ${inputBg} mb-3`}
                  placeholder="e.g. Denain"
                />
                <label className="block text-sm opacity-70 mb-1">Short description</label>
                <textarea
                  value={pendingLocation.description}
                  onChange={(e) => setPendingLocation({ ...pendingLocation, description: e.target.value })}
                  rows={2}
                  className={`w-full px-3 py-2 rounded-lg border ${borderColor} ${inputBg} mb-4 resize-none`}
                  placeholder="Why is this place notable?"
                />
                <div className="flex gap-3">
                  <button
                    onClick={() => { setPendingLocation(null); setPendingImages([]); }}
                    className={`flex-1 px-4 py-3 rounded-lg border ${borderColor}`}
                  >
                    Cancel
                  </button>
                  <button
                    onClick={saveLocation}
                    disabled={!pendingLocation.name.trim() || isSavingLocation}
                    className={`flex-1 ${buttonBg} text-white px-4 py-3 rounded-lg flex items-center justify-center gap-2 ${(!pendingLocation.name.trim() || isSavingLocation) ? 'opacity-50 cursor-not-allowed' : ''}`}
                  >
                    {isSavingLocation ? <Loader2 size={20} className="animate-spin" /> : 'Save'}
                  </button>
                </div>
              </div>
            </div>
          </div>
        )}

        {/* Bottom sheet: photo carousel + details for a saved pin.
            Dismissible three ways: X button, swipe down, or tapping the map. */}
        {viewingLocation && !pendingLocation && (
          <DismissibleSheet
            onDismiss={() => setViewingLocation(null)}
            className={`${cardBg} rounded-t-2xl shadow-2xl border-t ${borderColor} max-h-[85vh] overflow-y-auto`}
            style={{ paddingBottom: 'env(safe-area-inset-bottom)' }}
          >
            <div>
              <div className="w-10 h-1 rounded-full bg-gray-400 opacity-50 mx-auto mt-2" />
              <div className="p-4">
                <div className="flex items-center gap-2 mb-3">
                  <MapPin size={20} className="text-blue-500" />
                  <h2 className="text-lg font-semibold flex-1 truncate">{viewingLocation.name}</h2>
                  <button onClick={() => setViewingLocation(null)} aria-label="Close">
                    <X size={20} className="opacity-60 hover:opacity-100" />
                  </button>
                </div>
                {viewingLocation.description && (
                  <p className="text-sm opacity-70 mb-3">{viewingLocation.description}</p>
                )}
                <div className="h-[40vh] mb-4">
                  <ImageCarousel
                    images={viewingLocation.images}
                    loading={viewingImagesLoading}
                    darkMode={darkMode}
                  />
                </div>
                <div className="flex gap-3">
                  <button
                    onClick={() => setEditingLocation({ id: viewingLocation.id, name: viewingLocation.name, description: viewingLocation.description || '' })}
                    className={`flex-1 px-4 py-3 rounded-lg border ${borderColor} flex items-center justify-center gap-2`}
                  >
                    <Edit2 size={16} /> Edit
                  </button>
                  <button
                    onClick={() => deleteLocation(viewingLocation.id)}
                    className="flex-1 px-4 py-3 rounded-lg border border-red-500 text-red-500 hover:bg-red-500 hover:text-white transition-colors flex items-center justify-center gap-2"
                  >
                    <Trash2 size={16} /> Delete pin
                  </button>
                </div>
              </div>
            </div>
          </DismissibleSheet>
        )}

        {/* Edit an existing location */}
        {editingLocation && (
          <div className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center p-4 z-[1100]">
            <div className={`${cardBg} rounded-lg p-6 w-full max-w-md`}>
              <div className="flex items-center gap-3 mb-4">
                <MapPin size={22} className="text-blue-500" />
                <h2 className="text-xl font-semibold">Edit location</h2>
              </div>
              <label className="block text-sm opacity-70 mb-1">Location name</label>
              <input
                type="text"
                value={editingLocation.name}
                onChange={(e) => setEditingLocation({ ...editingLocation, name: e.target.value })}
                className={`w-full px-3 py-2 rounded-lg border ${borderColor} ${inputBg} mb-4`}
                placeholder="e.g. Denain"
              />
              <label className="block text-sm opacity-70 mb-1">Short description</label>
              <textarea
                value={editingLocation.description}
                onChange={(e) => setEditingLocation({ ...editingLocation, description: e.target.value })}
                rows={3}
                className={`w-full px-3 py-2 rounded-lg border ${borderColor} ${inputBg} mb-4 resize-none`}
                placeholder="Why is this place notable?"
              />
              <div className="flex gap-3">
                <button
                  onClick={() => setEditingLocation(null)}
                  className={`flex-1 px-4 py-3 rounded-lg border ${borderColor}`}
                >
                  Cancel
                </button>
                <button
                  onClick={saveLocationEdit}
                  disabled={!editingLocation.name.trim() || isSavingLocation}
                  className={`flex-1 ${buttonBg} text-white px-4 py-3 rounded-lg flex items-center justify-center gap-2 ${(!editingLocation.name.trim() || isSavingLocation) ? 'opacity-50 cursor-not-allowed' : ''}`}
                >
                  {isSavingLocation ? <Loader2 size={20} className="animate-spin" /> : 'Save'}
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    );
  }

  // Timeline View
  if (currentView === 'timelineView') {
    return (
      <div className={`min-h-screen ${theme} transition-colors`}>
        <OfflineBanner />
        <div className="max-w-4xl mx-auto p-6">
          {/* Header */}
          <div className="flex items-center gap-4 mb-6">
            <button
              onClick={() => setCurrentView('book')}
              className={`px-4 py-2 rounded-lg border ${borderColor}`}
            >
              ← Back
            </button>
            <div className="flex-1">
              <h1 className="text-2xl font-bold flex items-center gap-2">
                <Clock size={22} /> Timeline
              </h1>
              <p className="text-sm opacity-70">{currentBook.title}</p>
            </div>
          </div>

          {timelineLoading ? (
            <div className="flex items-center justify-center py-16">
              <Loader2 size={28} className="animate-spin text-blue-500" />
            </div>
          ) : timelineEvents.length === 0 ? (
            <div className="text-center py-12 opacity-60">
              <p>No events yet. Click the + button to add one!</p>
            </div>
          ) : (
            <div className="relative pl-8 mb-24">
              {/* Vertical dotted line */}
              <div
                className="absolute left-[7px] top-2 bottom-2 border-l-2 border-dotted"
                style={{ borderColor: darkMode ? '#4b5563' : '#d1d5db' }}
              />
              <div className="space-y-8">
                {timelineEvents.map(ev => (
                  <div key={ev.id} className="relative group">
                    {/* Dot */}
                    <div className={`absolute -left-[27px] top-1.5 w-4 h-4 rounded-full border-2 ${darkMode ? 'border-blue-400 bg-gray-900' : 'border-blue-500 bg-gray-50'}`} />
                    <p className="text-blue-500 text-lg font-bold leading-tight">
                      {formatEventDate(ev.year, ev.month, ev.day)}
                    </p>
                    <div className="flex items-start justify-between gap-2">
                      <p className="font-semibold mt-1">{ev.name}</p>
                      <div className="flex items-center gap-1 flex-shrink-0">
                        <button
                          onClick={() => openEditEvent(ev)}
                          className="p-1.5 rounded-lg opacity-0 group-hover:opacity-100 transition-opacity hover:bg-blue-500 hover:text-white"
                          aria-label="Edit event"
                        >
                          <Edit2 size={16} />
                        </button>
                        <button
                          onClick={() => deleteTimelineEvent(ev.id)}
                          className="p-1.5 rounded-lg opacity-0 group-hover:opacity-100 transition-opacity hover:bg-red-500 hover:text-white"
                          aria-label="Delete event"
                        >
                          <Trash2 size={16} />
                        </button>
                      </div>
                    </div>
                    {ev.description && (
                      <p className="text-sm opacity-70 mt-1">{ev.description}</p>
                    )}
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>

        {/* Add Event Button */}
        <div className="fixed bottom-6 left-0 right-0 px-6 z-10">
          <div className="max-w-4xl mx-auto">
            <button
              onClick={openAddEvent}
              className={`w-full ${buttonBg} text-white py-4 rounded-lg flex items-center justify-center gap-2 shadow-lg`}
            >
              <Plus size={24} />
              Add Event
            </button>
          </div>
        </div>

        {/* Add Event Modal */}
        {showEventForm && (
          <div className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center p-4 z-50">
            <div className={`${cardBg} rounded-lg p-6 w-full max-w-md`}>
              <div className="flex items-center justify-between mb-4">
                <h2 className="text-xl font-semibold flex items-center gap-2">
                  <Clock size={22} className="text-blue-500" /> {editingEventId ? 'Edit event' : 'Add event'}
                </h2>
                <button onClick={closeEventForm}>
                  <X size={20} className="opacity-60 hover:opacity-100" />
                </button>
              </div>
              <div className="grid grid-cols-3 gap-3 mb-4">
                <div>
                  <label className="block text-sm opacity-70 mb-1">Year *</label>
                  <input
                    type="number"
                    value={eventForm.year}
                    onChange={(e) => setEventForm({ ...eventForm, year: e.target.value })}
                    className={`w-full px-3 py-2 rounded-lg border ${borderColor} ${inputBg}`}
                    placeholder="1712"
                  />
                </div>
                <div>
                  <label className="block text-sm opacity-70 mb-1">Month</label>
                  <input
                    type="number"
                    min="1"
                    max="12"
                    value={eventForm.month}
                    onChange={(e) => setEventForm({ ...eventForm, month: e.target.value })}
                    className={`w-full px-3 py-2 rounded-lg border ${borderColor} ${inputBg}`}
                    placeholder="7"
                  />
                </div>
                <div>
                  <label className="block text-sm opacity-70 mb-1">Day</label>
                  <input
                    type="number"
                    min="1"
                    max="31"
                    value={eventForm.day}
                    onChange={(e) => setEventForm({ ...eventForm, day: e.target.value })}
                    className={`w-full px-3 py-2 rounded-lg border ${borderColor} ${inputBg}`}
                    placeholder="24"
                  />
                </div>
              </div>
              <p className="text-xs opacity-50 -mt-2 mb-4">Use a negative year for BC (e.g. -44). Month &amp; day are optional.</p>
              <label className="block text-sm opacity-70 mb-1">Event name *</label>
              <input
                type="text"
                value={eventForm.name}
                onChange={(e) => setEventForm({ ...eventForm, name: e.target.value })}
                className={`w-full px-3 py-2 rounded-lg border ${borderColor} ${inputBg} mb-4`}
                placeholder="Battle of Denain"
              />
              <label className="block text-sm opacity-70 mb-1">Short description</label>
              <textarea
                value={eventForm.description}
                onChange={(e) => setEventForm({ ...eventForm, description: e.target.value })}
                rows={3}
                className={`w-full px-3 py-2 rounded-lg border ${borderColor} ${inputBg} mb-4 resize-none`}
                placeholder="What happened?"
              />
              <div className="flex gap-3">
                <button
                  onClick={closeEventForm}
                  className={`flex-1 px-4 py-3 rounded-lg border ${borderColor}`}
                >
                  Cancel
                </button>
                <button
                  onClick={saveTimelineEvent}
                  disabled={!eventForm.year.trim() || !eventForm.name.trim() || isSavingEvent}
                  className={`flex-1 ${buttonBg} text-white px-4 py-3 rounded-lg flex items-center justify-center gap-2 ${(!eventForm.year.trim() || !eventForm.name.trim() || isSavingEvent) ? 'opacity-50 cursor-not-allowed' : ''}`}
                >
                  {isSavingEvent ? <Loader2 size={20} className="animate-spin" /> : 'Save'}
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    );
  }

  // Book View
  return (
    <div className={`min-h-screen ${theme} transition-colors`}>
      <OfflineBanner />
      <div className="max-w-4xl mx-auto p-6">
        {/* Header */}
        <div className="flex items-center gap-4 mb-6">
          <button
            onClick={() => setCurrentView('list')}
            className={`px-4 py-2 rounded-lg border ${borderColor}`}
          >
            ← Back
          </button>
          <div className="flex-1 min-w-0">
            <h1 className="text-2xl font-bold">{currentBook.title}</h1>
            <p className="text-sm opacity-70">by {currentBook.author}</p>
          </div>
          {/* Finished books show a static badge; unfinished ones show the
              action that gets them there. No path back — 'read' is final. */}
          {currentBook.readingStatus === 'read' ? (
            <ReadingStatusBadge status="read" className="flex-shrink-0" />
          ) : (
            <button
              onClick={markBookAsRead}
              className={`flex-shrink-0 px-3 py-1.5 rounded-full text-xs font-medium border ${borderColor} hover:bg-green-500 hover:text-white hover:border-green-500 transition-colors`}
              title="Mark this book as finished"
            >
              Mark as Read
            </button>
          )}
        </div>

        {/* Tabs */}
        <div className="flex gap-2 mb-6">
          <button
            onClick={() => setActiveTab('voice')}
            className={`flex-1 py-3 rounded-lg font-medium transition-colors ${
              activeTab === 'voice'
                ? `${buttonBg} text-white`
                : `${cardBg} border ${borderColor}`
            }`}
          >
            Voice Notes
          </button>
          <button
            onClick={() => setActiveTab('type')}
            className={`flex-1 py-3 rounded-lg font-medium transition-colors ${
              activeTab === 'type'
                ? `${buttonBg} text-white`
                : `${cardBg} border ${borderColor}`
            }`}
          >
            Quick Notes
          </button>
          <button
            onClick={() => setActiveTab('visualize')}
            className={`flex-1 py-3 rounded-lg font-medium transition-colors ${
              activeTab === 'visualize'
                ? `${buttonBg} text-white`
                : `${cardBg} border ${borderColor}`
            }`}
          >
            Visualize
          </button>
        </div>

        {/* Voice Mode */}
        {activeTab === 'voice' && (
          <div>
            {/* Entries */}
            <div className="space-y-4 mb-24">
              {currentBook.voiceEntries.map(entry => (
                <div
                  key={entry.id}
                  className={`${cardBg} border ${borderColor} rounded-lg p-4 relative group cursor-pointer transition-all hover:shadow-md`}
                  onClick={() => openVoiceDetail(entry)}
                >
                  <div
                    className="absolute top-3 right-3 flex gap-2 opacity-0 group-hover:opacity-100 transition-opacity z-10"
                    onClick={(e) => e.stopPropagation()}
                  >
                    <button
                      onClick={(e) => {
                        e.stopPropagation();
                        deleteVoiceEntry(entry.id);
                      }}
                      className="p-2 rounded-lg hover:bg-red-500 hover:text-white transition-colors"
                    >
                      <Trash2 size={16} />
                    </button>
                  </div>
                  <p className="text-sm opacity-60 mb-2">{formatDate(entry.timestamp)}</p>
                  <p className="whitespace-nowrap overflow-hidden text-ellipsis pr-20 font-medium">
                    {entry.title || entry.rawText}
                  </p>
                  {entry.title && (
                    <p className="text-sm opacity-60 mt-1 whitespace-nowrap overflow-hidden text-ellipsis pr-20">
                      {entry.rawText}
                    </p>
                  )}
                  <p className="text-xs opacity-50 mt-1">Click to view full note</p>
                </div>
              ))}

              {currentBook.voiceEntries.length === 0 && (
                <div className="text-center py-12 opacity-60">
                  <p>No voice notes yet. Click the mic button to record!</p>
                </div>
              )}
            </div>

            {/* Add Voice Note Button */}
            <div className="fixed bottom-6 left-0 right-0 px-6 z-10">
              <div className="max-w-4xl mx-auto">
                <button
                  onClick={() => {
                    setCurrentView('voiceRecording');
                    setTimeout(() => startRecording(), 300);
                  }}
                  className={`w-full ${buttonBg} text-white py-4 rounded-lg flex items-center justify-center gap-2 shadow-lg`}
                >
                  <Mic size={24} />
                  Add Voice Note
                </button>
              </div>
            </div>
          </div>
        )}

        {/* Type Mode */}
        {activeTab === 'type' && (
          <div>
            <div className="space-y-4 mb-24">
              {currentBook.typeEntries.map(entry => (
                <div key={entry.id} className={`${cardBg} border ${borderColor} rounded-lg p-4 group`}>
                  <div className="flex items-center justify-between">
                    <div className="flex-1">
                      <p className="text-sm opacity-60 mb-1">{formatDate(entry.timestamp)}</p>
                      <p className="font-medium">{entry.text}</p>
                    </div>
                    <div className="flex gap-2">
                      <button
                        onClick={() => searchGoogle(entry.text)}
                        className={`p-2 rounded-lg border ${borderColor} hover:bg-blue-500 hover:text-white hover:border-blue-500 transition-colors`}
                      >
                        <Search size={18} />
                      </button>
                      <button
                        onClick={() => startEditType(entry)}
                        className="p-2 rounded-lg opacity-0 group-hover:opacity-100 transition-opacity hover:bg-blue-500 hover:text-white"
                      >
                        <Edit2 size={18} />
                      </button>
                      <button
                        onClick={() => deleteTypeEntry(entry.id)}
                        className="p-2 rounded-lg opacity-0 group-hover:opacity-100 transition-opacity hover:bg-red-500 hover:text-white"
                      >
                        <Trash2 size={18} />
                      </button>
                    </div>
                  </div>
                </div>
              ))}

              {currentBook.typeEntries.length === 0 && (
                <div className="text-center py-12 opacity-60">
                  <p>No quick notes yet. Click the + button to add one!</p>
                </div>
              )}
            </div>

            {/* Add Quick Note Button */}
            <div className="fixed bottom-6 left-0 right-0 px-6 z-10">
              <div className="max-w-4xl mx-auto">
                <button
                  onClick={() => setCurrentView('typeInput')}
                  className={`w-full ${buttonBg} text-white py-4 rounded-lg flex items-center justify-center gap-2 shadow-lg`}
                >
                  <Plus size={24} />
                  Add Quick Note
                </button>
              </div>
            </div>
          </div>
        )}

        {/* Visualize Mode */}
        {activeTab === 'visualize' && (
          <div>
            {!dataService.isCloudMode(user?.id) ? (
              <div className={`${cardBg} border ${borderColor} rounded-lg p-8 text-center`}>
                <Cloud size={40} className="mx-auto mb-4 opacity-40" />
                <p className="font-medium mb-1">Sign in to use Visualize</p>
                <p className="text-sm opacity-60">
                  Locations and timelines are stored in the cloud, so you'll need to sign in with Google first.
                </p>
              </div>
            ) : (
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <button
                  onClick={openMapView}
                  className={`${cardBg} border ${borderColor} rounded-lg p-6 flex flex-col items-center gap-3 transition-all hover:shadow-md`}
                >
                  <Globe size={44} className="text-blue-500" />
                  <span className="text-lg font-semibold">Locations</span>
                  {visualPreviews.loading ? (
                    <Loader2 size={18} className="animate-spin opacity-50" />
                  ) : visualPreviews.location ? (
                    <div className="w-full text-left">
                      {visualPreviews.location.images?.length > 0 && (
                        <div className="grid grid-cols-3 gap-1 mb-2">
                          {visualPreviews.location.images.slice(0, 3).map(img => (
                            <img
                              key={img.url}
                              src={img.url}
                              alt=""
                              className="w-full h-16 object-cover rounded-md"
                              loading="lazy"
                            />
                          ))}
                        </div>
                      )}
                      <p className="text-sm font-medium flex items-center gap-1.5">
                        <MapPin size={14} className="text-blue-500 flex-shrink-0" />
                        <span className="truncate">{visualPreviews.location.name}</span>
                      </p>
                      <p className="text-xs opacity-50 mt-0.5">
                        Saved {new Date(visualPreviews.location.timestamp).toLocaleDateString()}
                      </p>
                    </div>
                  ) : (
                    <span className="text-sm opacity-60 text-center">Pin notable places on an interactive map</span>
                  )}
                </button>
                <button
                  onClick={openTimelineView}
                  className={`${cardBg} border ${borderColor} rounded-lg p-6 flex flex-col items-center gap-3 transition-all hover:shadow-md`}
                >
                  <Clock size={44} className="text-blue-500" />
                  <span className="text-lg font-semibold">Timeline</span>
                  {visualPreviews.loading ? (
                    <Loader2 size={18} className="animate-spin opacity-50" />
                  ) : visualPreviews.event ? (
                    <div className="w-full text-left">
                      <div
                        className="border-l-2 border-dotted pl-3"
                        style={{ borderColor: darkMode ? '#4b5563' : '#d1d5db' }}
                      >
                        <p className="text-blue-500 text-sm font-bold">
                          {formatEventDate(visualPreviews.event.year, visualPreviews.event.month, visualPreviews.event.day)}
                        </p>
                        <p className="text-sm font-medium truncate">{visualPreviews.event.name}</p>
                      </div>
                      <p className="text-xs opacity-50 mt-1.5">
                        Saved {new Date(visualPreviews.event.timestamp).toLocaleDateString()}
                      </p>
                    </div>
                  ) : (
                    <span className="text-sm opacity-60 text-center">Arrange notable events chronologically</span>
                  )}
                </button>
              </div>
            )}
          </div>
        )}
      </div>

      {/* Summarization Prompt Modal */}
      {showSummarizePrompt && (
        <div className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center p-4 z-50">
          <div className={`${cardBg} rounded-lg p-6 w-full max-w-md`}>
            <div className="flex items-center gap-3 mb-4">
              <Sparkles size={24} className="text-blue-500" />
              <h2 className="text-xl font-semibold">Summarize with AI?</h2>
            </div>
            <p className="text-sm opacity-70 mb-6">
              Generate a bullet point summary and title for this voice note using AI.
              {!localStorage.getItem('llmModelDownloaded') && (
                <span className="block mt-2 text-amber-500">
                  Note: First-time use requires downloading the AI model (~500MB).
                </span>
              )}
            </p>
            {isSummarizing ? (
              <div className="flex items-center justify-center gap-3 py-4">
                <Loader2 size={24} className="animate-spin text-blue-500" />
                <span>Generating summary...</span>
              </div>
            ) : (
              <div className="flex gap-3">
                <button
                  onClick={() => handleSummarizeAfterRecording(false)}
                  className={`flex-1 px-4 py-3 rounded-lg border ${borderColor}`}
                >
                  Not Now
                </button>
                <button
                  onClick={() => handleSummarizeAfterRecording(true)}
                  className={`flex-1 ${buttonBg} text-white px-4 py-3 rounded-lg flex items-center justify-center gap-2`}
                >
                  <Sparkles size={20} />
                  Yes, Summarize
                </button>
              </div>
            )}
          </div>
        </div>
      )}

      {/* LLM Loading Modal */}
      {showLlmLoadingModal && (
        <div className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center p-4 z-50">
          <div className={`${cardBg} rounded-lg p-6 w-full max-w-md`}>
            <div className="flex items-center gap-3 mb-4">
              <Download size={24} className="text-blue-500" />
              <h2 className="text-xl font-semibold">Loading AI Model</h2>
            </div>
            <p className="text-sm opacity-70 mb-4">
              Downloading AI model (~500MB). This only happens once and will be cached for future use.
            </p>
            <div className="w-full bg-gray-200 rounded-full h-3 mb-2">
              <div
                className="bg-blue-500 h-3 rounded-full transition-all duration-300"
                style={{ width: `${llmProgress}%` }}
              />
            </div>
            <p className="text-sm opacity-60 text-center">{llmProgress}%</p>
            {llmProgressText && (
              <p className="text-xs opacity-50 text-center mt-1 truncate">{llmProgressText}</p>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

function App() {
  return (
    <AuthProvider>
      <AppContent />
    </AuthProvider>
  );
}

export default App;
