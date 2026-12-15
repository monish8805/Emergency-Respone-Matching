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

async function createMap(el: HTMLElement, centre: Point, zoom: number): Promise<{ L: typeof import("leaflet"); map: LeafletMap }> {
  const L = (await import("leaflet")).default;
  const map = L.map(el, { scrollWheelZoom: false }).setView([centre.lat, centre.lng], zoom);
  L.tileLayer(TILES, { maxZoom: 19, attribution: CREDIT }).addTo(map);
  return { L, map };
}

// Click the map (or use your location) to fill in the coordinates; it calls onPick("lat, lng").
export function LocationPicker({ value, onPick }: { value: string; onPick: (coordinates: string) => void }) {
  const box = useRef<HTMLDivElement>(null);
  const ctx = useRef<{ L: typeof import("leaflet"); map: LeafletMap; layer: LayerGroup } | null>(null);
  const pick = useRef(onPick);
  pick.current = onPick;
  const [note, setNote] = useState("");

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
      map.on("click", (e) => pick.current(`${e.latlng.lat.toFixed(5)}, ${e.latlng.lng.toFixed(5)}`));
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

  function useMyLocation() {
    if (!navigator.geolocation) return setNote("This browser cannot find your location.");
    setNote("Finding your location…");
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        setNote("");
        pick.current(`${pos.coords.latitude.toFixed(5)}, ${pos.coords.longitude.toFixed(5)}`);
        ctx.current?.map.setView([pos.coords.latitude, pos.coords.longitude], 15);
      },
      () => setNote("Could not get your location. Click the map instead."),
      { timeout: 8000 },
    );
  }

  return (
    <div className="map-picker">
      <div ref={box} className="map map-small" />
      <div className="map-bar">
        <button type="button" className="secondary" onClick={useMyLocation}>
          Use my location
        </button>
        <small className="hint">{note || "Click the map to set the location."}</small>
      </div>
    </div>
  );
}

export interface Marker extends Point {
  colour: string;
  title: string;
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
    c.layer.clearLayers();
    for (const m of markers) {
      c.L.circleMarker([m.lat, m.lng], { radius: 8, color: "#fff", weight: 2, fillColor: m.colour, fillOpacity: 0.95 })
        .bindPopup(m.title)
        .addTo(c.layer);
    }
    // Zoom to fit once; after that leave the view where the admin put it while the data refreshes.
    if (markers.length && !fitted.current) {
      fitted.current = true;
      c.map.fitBounds(c.L.latLngBounds(markers.map((m) => [m.lat, m.lng] as [number, number])), { padding: [30, 30], maxZoom: 14 });
    }
  }, [markers, ready]);

  return <div ref={box} className="map map-large" />;
}
