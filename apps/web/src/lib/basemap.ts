/**
 * The basemap: OpenFreeMap's Liberty, or its Dark lifted to Atmos's dark palette. Shared by
 * the map and the plane map.
 */
import type { Map as MapLibreMap } from 'maplibre-gl';

export function basemapStyle(theme: 'light' | 'dark') {
  return `https://tiles.openfreemap.org/styles/${theme === 'dark' ? 'dark' : 'liberty'}`;
}

/**
 * OpenFreeMap's Dark has land almost black (12,12,12) and water barely different (27,27,29),
 * lighter than the land. Lift the land to a dark slate in Atmos's own dark palette, sink the
 * water below it with a little blue so coasts and lochs read, and give woods, parks, roads
 * and borders just enough to see. Still a dark map.
 */
export const DARK_LIFT: Record<string, Record<string, string>> = {
  background: { 'background-color': '#1b252d' },
  water: { 'fill-color': '#0b1621' },
  waterway: { 'line-color': '#0e1b27' },
  landcover_ice_shelf: { 'fill-color': '#26313a' },
  landcover_glacier: { 'fill-color': '#26313a' },
  landuse_residential: { 'fill-color': '#252e36' },
  landcover_wood: { 'fill-color': '#1d2b25' },
  landuse_park: { 'fill-color': '#1f2c27' },
  building: { 'fill-color': '#202a32', 'fill-outline-color': '#2c3842' },
  'aeroway-area': { 'fill-color': '#202930' },
  highway_path: { 'line-color': '#34404a' },
  highway_minor: { 'line-color': '#2a353e' },
  highway_major_inner: { 'line-color': '#34414b' },
  highway_major_subtle: { 'line-color': '#2e3a43' },
  highway_motorway_subtle: { 'line-color': '#2e3a43' },
  boundary_state: { 'line-color': '#4d5c68' },
  'boundary_country_z0-4': { 'line-color': '#5a6a77' },
  'boundary_country_z5-': { 'line-color': '#5a6a77' },
};

/** Repaints the dark basemap's land, water and roads (see DARK_LIFT). */
export function liftDark(m: MapLibreMap) {
  for (const [layer, paint] of Object.entries(DARK_LIFT)) {
    if (!m.getLayer(layer)) continue;
    for (const [prop, value] of Object.entries(paint)) {
      m.setPaintProperty(layer, prop as Parameters<typeof m.setPaintProperty>[1], value);
    }
  }
}
