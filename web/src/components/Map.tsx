import { useEffect, useRef, useState } from "react";
import "leaflet/dist/leaflet.css";
import type { Map as LeafletMap, LayerGroup } from "leaflet";

// Maps use Leaflet with OpenStreetMap tiles: free, no account and no API key. Leaflet needs the browser
// (it touches `window`), so it is only imported inside effects and the page still renders on the server.
// Markers are drawn as coloured circles, so no image files are needed.

export interface Point {
  lat: number;
  lng: number;
}

// "12.97, 77.59" -> a point; a zone name such as "Zone A" -> null (same rule as the backend).
export function parsePoint(text: string): Point | null {
  const m = /^\(?\s*([-+]?\d+(?:\.\d+)?)\s*[,\s]\s*([-+]?\d+(?:\.\d+)?)\s*\)?$/.exec(text.trim());
  if (!m) return null;
  const lat = Number(m[1]);
  const lng = Number(m[2]);
  return lat >= -90 && lat <= 90 && lng >= -180 && lng <= 180 ? { lat, lng } : null;
}

const START: Point = { lat: 12.9716, lng: 77.5946 }; // where the map opens when nothing is chosen yet
const TILES = "https://tile.openstreetmap.org/{z}/{x}/{y}.png";
const CREDIT = '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors';

export interface Place extends Point {
  name: string;
}

// OpenStreetMap's free Nominatim search. Its rules: one search per click (no search-as-you-type), and the
// browser sends our page as the referrer. Nothing about the signed-in user is sent, only the typed place.
export async function findPlaces(text: string): Promise<Place[]> {
  const res = await fetch(`https://nominatim.openstreetmap.org/search?format=jsonv2&limit=5&q=${encodeURIComponent(text.trim())}`, {
    headers: { accept: "application/json" },
  });
  if (!res.ok) throw new Error(`search failed (${res.status})`);
  const rows = (await res.json()) as Array<{ lat: string; lon: string; display_name: string }>;
  return rows.map((r) => ({ lat: Number(r.lat), lng: Number(r.lon), name: r.display_name }));
}

// The name of the place at a point (reverse search); null when it cannot be found.
async function nameOf(lat: number, lng: number, zoom = 18): Promise<string | null> {
  try {
    const res = await fetch(`https://nominatim.openstreetmap.org/reverse?format=jsonv2&zoom=${zoom}&lat=${lat}&lon=${lng}`, { headers: { accept: "application/json" } });
    if (!res.ok) return null;
    return ((await res.json()) as { display_name?: string }).display_name ?? null;
  } catch {
    return null;
  }
}

async function createMap(el: HTMLElement, centre: Point, zoom: number): Promise<{ L: typeof import("leaflet"); map: LeafletMap }> {
  const L = (await import("leaflet")).default;
  const map = L.map(el, { scrollWheelZoom: false }).setView([centre.lat, centre.lng], zoom);
  L.tileLayer(TILES, { maxZoom: 19, attribution: CREDIT }).addTo(map);
  return { L, map };
}

// Click the map (or use your location) to fill in the coordinates; it calls onPick("lat, lng").
// This is the whole Location field. People search for a place by name (or click the map); the coordinates
// behind it are kept for the backend and not shown. Only when a search finds nothing does a button offer
// typing latitude and longitude instead.
export function LocationPicker({
  value,
  place,
  onChange: onPick,
  hint,
}: {
  value: string;
  place: string;
  onChange: (location: string, place?: string) => void;
  hint?: string;
}) {
  const box = useRef<HTMLDivElement>(null);
  const ctx = useRef<{ L: typeof import("leaflet"); map: LeafletMap; layer: LayerGroup } | null>(null);
  const pick = useRef(onPick);
  pick.current = onPick;
  const latest = useRef(0);

  // Set the coordinates at once, then fill in the readable name when OpenStreetMap answers (if it does).
  function setPoint(lat: number, lng: number, known?: string) {
    const coords = `${lat.toFixed(5)}, ${lng.toFixed(5)}`;
    const id = ++latest.current;
    pick.current(coords, known);
    if (known) return;
    void nameOf(lat, lng).then((name) => name && id === latest.current && pick.current(coords, name));
  }
  const [note, setNote] = useState("");
  const [query, setQuery] = useState("");
  const [found, setFound] = useState<Place[] | null>(null);
  const [typing, setTyping] = useState(false); // typing latitude, longitude instead of searching by name
  const [stuck, setStuck] = useState(false); // a search found nothing, so offer the coordinates

  useEffect(() => {
    let gone = false;
    let made: LeafletMap | undefined;
    (async () => {
      if (!box.current) return;
      const start = parsePoint(value) ?? START;
      const { L, map } = await createMap(box.current, start, parsePoint(value) ? 14 : 11);
      if (gone) return map.remove();
      made = map;
      ctx.current = { L, map, layer: L.layerGroup().addTo(map) };
      map.on("click", (e) => setPoint(e.latlng.lat, e.latlng.lng));
      draw();
    })();
    return () => {
      gone = true;
      made?.remove();
      ctx.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function draw() {
    const c = ctx.current;
    if (!c) return;
    c.layer.clearLayers();
    const p = parsePoint(value);
    if (p) {
      c.L.circleMarker([p.lat, p.lng], { radius: 9, color: "#fff", weight: 3, fillColor: "#b71c1c", fillOpacity: 1 }).addTo(c.layer);
      if (!c.map.getBounds().contains([p.lat, p.lng])) c.map.setView([p.lat, p.lng]);
    }
  }
  useEffect(draw, [value]);

  // Type a place ("Indiranagar, Bengaluru", "Sangareddy") and choose from what OpenStreetMap finds.
  async function search() {
    if (query.trim().length < 3) return setNote("Type at least 3 letters of a place name.");
    setNote("Searching…");
    setFound(null);
    try {
      const places = await findPlaces(query);
      setFound(places);
      setStuck(places.length === 0);
      setNote(places.length ? "Choose the right place:" : "Nothing found. Try adding the city, click the map, or use the button below.");
    } catch {
      setStuck(true);
      setNote("Search is not available right now (it needs internet). Click the map or use the button below.");
    }
  }

  function choose(place: Place) {
    setPoint(place.lat, place.lng, place.name);
    ctx.current?.map.setView([place.lat, place.lng], 15);
    setFound(null);
    setStuck(false);
    setNote("Click the map to fine-tune the spot.");
  }

  function useMyLocation() {
    if (!navigator.geolocation) return setNote("This browser cannot find your location.");
    setNote("Finding your location…");
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        setNote("");
        setPoint(pos.coords.latitude, pos.coords.longitude);
        ctx.current?.map.setView([pos.coords.latitude, pos.coords.longitude], 15);
      },
      () => setNote("Could not get your location. Click the map instead."),
      { timeout: 8000 },
    );
  }

  const chosen = value ? (place ? place.split(",").slice(0, 3).join(",") : value) : "";

  return (
    <div className="map-picker">
      <label>
        Location
        {typing ? (
          <input
            value={value}
            onChange={(e) => pick.current(e.target.value)}
            placeholder="Latitude, longitude  e.g. 12.97, 77.59"
            aria-label="Latitude, longitude"
          />
        ) : (
          <div className="map-search">
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              // Enter searches; it must not submit the form it sits in.
              onKeyDown={(e) => e.key === "Enter" && (e.preventDefault(), void search())}
              placeholder="Search a place, e.g. Indiranagar, Bengaluru"
              aria-label="Search a place"
            />
            <button type="button" className="secondary" onClick={() => void search()}>
              Search
            </button>
          </div>
        )}
      </label>
      {/* Makes the browser ask for a location when none is chosen; the visible field above may be a search box. */}
      <input className="sr-required" required value={value} onChange={() => {}} tabIndex={-1} aria-hidden="true" title="Choose a location" />
      {!typing && chosen && <p className="map-chosen">Selected: <strong>{chosen}</strong></p>}
      {hint && <small className="hint">{hint}</small>}
      {found && found.length > 0 && (
        <ul className="map-results">
          {found.map((p) => (
            <li key={`${p.lat},${p.lng}`}>
              <button type="button" onClick={() => choose(p)}>
                {p.name}
              </button>
            </li>
          ))}
        </ul>
      )}
      <div ref={box} className="map map-small" />
      <div className="map-bar">
        <button type="button" className="secondary" onClick={useMyLocation}>
          Use my location
        </button>
        <small className="hint">{note || "Click the map to set the location."}</small>
      </div>
      {!typing && stuck && (
        <button type="button" className="secondary" onClick={() => (setTyping(true), setNote(""))}>
          Can't find it? Enter latitude and longitude
        </button>
      )}
      {typing && (
        <button type="button" className="secondary" onClick={() => (setTyping(false), pick.current(""), setStuck(false))}>
          Search by place name instead
        </button>
      )}
    </div>
  );
}

export interface Marker extends Point {
  colour: string;
  // The popup, one line each. Built as text, never as HTML, because some of it is typed by users.
  lines: string[];
  // Also look up the place name for the (approximate) point when the popup opens.
  coarse?: boolean;
}

function popup(m: Marker): HTMLElement {
  const box = document.createElement("div");
  m.lines.forEach((line, i) => {
    const el = document.createElement(i === 0 ? "strong" : "div");
    el.textContent = line;
    box.appendChild(el);
  });
  if (m.coarse) {
    const where = document.createElement("div");
    where.className = "muted";
    box.appendChild(where);
    box.dataset.lat = String(m.lat);
    box.dataset.lng = String(m.lng);
  }
  return box;
}

// The public feed only knows an approximate area, written "near 13.0, 77.6" (one decimal, about 10 km).
export function areaPoint(area: string): Point | null {
  const m = /^near\s+(-?\d+(?:\.\d+)?),\s*(-?\d+(?:\.\d+)?)$/.exec(area.trim());
  return m ? { lat: Number(m[1]), lng: Number(m[2]) } : null;
}

// Every marker at once, zoomed to fit; used for the admin's live overview.
export function OverviewMap({ markers }: { markers: Marker[] }) {
  const box = useRef<HTMLDivElement>(null);
  const ctx = useRef<{ L: typeof import("leaflet"); map: LeafletMap; layer: LayerGroup } | null>(null);
  const [ready, setReady] = useState(false);
  const fitted = useRef(false);
  // The page refreshes its data every few seconds; redrawing identical markers would close an open popup.
  const latest = useRef(markers);
  latest.current = markers;
  const signature = JSON.stringify(markers);

  useEffect(() => {
    let gone = false;
    let made: LeafletMap | undefined;
    (async () => {
      if (!box.current) return;
      const { L, map } = await createMap(box.current, START, 11);
      if (gone) return map.remove();
      made = map;
      ctx.current = { L, map, layer: L.layerGroup().addTo(map) };
      setReady(true);
    })();
    return () => {
      gone = true;
      made?.remove();
      ctx.current = null;
    };
  }, []);

  useEffect(() => {
    const c = ctx.current;
    if (!c || !ready) return;
    const markers = latest.current;
    c.layer.clearLayers();
    for (const m of markers) {
      c.L.circleMarker([m.lat, m.lng], { radius: 8, color: "#fff", weight: 2, fillColor: m.colour, fillOpacity: 0.95 })
        .bindPopup(popup(m))
        .addTo(c.layer);
    }
    // A coarse marker (public feed) names its general area, at city level, when it is opened.
    c.layer.eachLayer((layer) =>
      layer.on("popupopen", (e) => {
        const box = (e as unknown as { popup: { getContent: () => HTMLElement } }).popup.getContent();
        const where = box.dataset.lat ? (box.lastElementChild as HTMLElement) : null;
        if (!where || where.textContent) return;
        where.textContent = "Finding the area…";
        void nameOf(Number(box.dataset.lat), Number(box.dataset.lng), 10).then((name) => (where.textContent = name ? `Area: ${name}` : ""));
      }),
    );
    // Zoom to fit once; after that leave the view where the admin put it while the data refreshes.
    if (markers.length && !fitted.current) {
      fitted.current = true;
      c.map.fitBounds(c.L.latLngBounds(markers.map((m) => [m.lat, m.lng] as [number, number])), { padding: [30, 30], maxZoom: 14 });
    }
  }, [signature, ready]);

  return <div ref={box} className="map map-large" />;
}
