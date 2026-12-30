import { useState, useEffect, useRef } from 'react';
import {
  APIProvider,
  Map as GoogleMap,
  InfoWindow,
  RenderingType,
  useMap,
} from '@vis.gl/react-google-maps';
import type { Place } from '../types';
import { shortCuisineLabel } from '../lib/cuisineLabel';
import {
  FALLBACK_ICON_ANCHOR,
  FALLBACK_ICON_SIZE,
  createWebGLPinOverlay,
  getFallbackPinIconUrl,
  placePinType,
  type PinOverlayController,
} from '../lib/webglPinOverlay';

// Centered on the Manhattan/Brooklyn/LIC core at zoom 12 so the initial map
// tiles match the actual browsing viewport immediately (no double tile load
// from booting at zoom 14 and immediately jumping out via fitBounds).
const NYC_CENTER = { lat: 40.728, lng: -73.988 };
const INITIAL_ZOOM = 12;

interface Props {
  places: Place[];
  isAdmin: boolean;
  onEdit: (p: Place) => void;
}

type RenderMode = 'pending' | 'webgl' | 'fallback';

function resolveRenderMode(map: google.maps.Map): RenderMode {
  const caps = map.getMapCapabilities?.();
  if (caps?.isWebGLOverlayViewAvailable) return 'webgl';

  const renderingType = map.getRenderingType?.();
  if (renderingType === google.maps.RenderingType.RASTER) return 'fallback';
  if (renderingType === google.maps.RenderingType.VECTOR && !import.meta.env.VITE_GOOGLE_MAPS_MAP_ID) {
    return 'fallback';
  }
  return 'pending';
}

function Markers({ places, isAdmin, onEdit }: Props) {
  const map = useMap();
  const overlayRef = useRef<PinOverlayController | null>(null);
  const fallbackMarkers = useRef(new Map<string, { place: Place; marker: google.maps.Marker }>());
  const [renderMode, setRenderMode] = useState<RenderMode>('pending');
  const [selectedId, setSelectedId] = useState<string | null>(null);

  // Detect whether Google Maps initialized with WebGLOverlayView support or
  // fell back to Raster (e.g. device without WebGL or missing Vector Map ID).
  useEffect(() => {
    if (!map) return;
    const syncMode = () => setRenderMode(resolveRenderMode(map));
    syncMode();
    const l1 = map.addListener('renderingtype_changed', syncMode);
    const l2 = map.addListener('mapcapabilities_changed', syncMode);
    // Safety net: if WebGL capabilities never arrive (e.g., restricted GPU or
    // misconfigured Map ID), fall back to pre-rasterized PNG markers so pins
    // are guaranteed to appear.
    const fallbackTimer = window.setTimeout(() => {
      setRenderMode(prev => (prev === 'pending' ? 'fallback' : prev));
    }, 2500);
    return () => {
      window.clearTimeout(fallbackTimer);
      l1.remove();
      l2.remove();
    };
  }, [map]);

  // Clear selection if the selected place is filtered out or removed.
  useEffect(() => {
    if (!selectedId) return;
    if (!places.some(p => p.id === selectedId)) {
      setSelectedId(null);
    }
  }, [places, selectedId]);

  // Primary path: single GPU WebGLOverlayView draw call + single tap listener.
  useEffect(() => {
    if (!map || renderMode !== 'webgl') return;
    const controller = createWebGLPinOverlay(map);
    overlayRef.current = controller;

    const clickListener = map.addListener('click', (event: google.maps.MapMouseEvent) => {
      const hit = controller.hitTestEvent(event, 10);
      setSelectedId(prev => (hit ? (prev === hit.id ? null : hit.id) : null));
    });

    // Show pointer cursor on desktop hover without adding mousemove overhead on touch devices.
    let moveListener: google.maps.MapsEventListener | null = null;
    let lastCursor: 'pointer' | null = null;
    if (window.matchMedia?.('(pointer: fine)').matches) {
      moveListener = map.addListener('mousemove', (event: google.maps.MapMouseEvent) => {
        const nextCursor = controller.hitTestEvent(event, 0) ? 'pointer' : null;
        if (nextCursor !== lastCursor) {
          lastCursor = nextCursor;
          map.setOptions({ draggableCursor: nextCursor });
        }
      });
    }

    return () => {
      clickListener.remove();
      moveListener?.remove();
      if (lastCursor) map.setOptions({ draggableCursor: null });
      controller.destroy();
      overlayRef.current = null;
    };
  }, [map, renderMode]);

  // Push updated filtered places / selection to the GPU vertex buffer.
  useEffect(() => {
    if (renderMode !== 'webgl' || !overlayRef.current) return;
    overlayRef.current.setPlaces(places, selectedId);
  }, [renderMode, places, selectedId]);

  // Fallback path (only if the device/browser forces Raster rendering):
  // pre-rasterized 2x PNG markers with opacity baked into the icon.
  useEffect(() => {
    const entries = fallbackMarkers.current;
    if (!map || renderMode !== 'fallback') {
      for (const { marker } of entries.values()) {
        google.maps.event.clearInstanceListeners(marker);
        marker.setMap(null);
      }
      entries.clear();
      return;
    }

    const ids = new Set(places.map(place => place.id));
    for (const [id, { marker }] of entries) {
      if (ids.has(id)) continue;
      google.maps.event.clearInstanceListeners(marker);
      marker.setMap(null);
      entries.delete(id);
    }

    const scaledSize = new google.maps.Size(FALLBACK_ICON_SIZE.width, FALLBACK_ICON_SIZE.height);
    const anchor = new google.maps.Point(FALLBACK_ICON_ANCHOR.x, FALLBACK_ICON_ANCHOR.y);

    for (const place of places) {
      const entry = entries.get(place.id);
      if (entry?.place === place) continue;
      const options: google.maps.MarkerOptions = {
        position: { lat: place.lat!, lng: place.lng! },
        icon: {
          url: getFallbackPinIconUrl(placePinType(place), place.hasBeenTo),
          scaledSize,
          anchor,
        },
        title: place.name,
      };
      if (entry) {
        entry.marker.setOptions(options);
        entry.place = place;
      } else {
        const marker = new google.maps.Marker({ map, optimized: true, ...options });
        marker.addListener('click', () => setSelectedId(id => (id === place.id ? null : place.id)));
        entries.set(place.id, { marker, place });
      }
    }
  }, [map, renderMode, places]);

  // Cleanup fallback markers on unmount.
  useEffect(() => {
    const entries = fallbackMarkers.current;
    return () => {
      for (const { marker } of entries.values()) {
        google.maps.event.clearInstanceListeners(marker);
        marker.setMap(null);
      }
      entries.clear();
    };
  }, [map]);

  const place = selectedId ? places.find(p => p.id === selectedId) : null;
  if (!place || place.lat == null || place.lng == null) return null;

  return (
    <InfoWindow
      position={{ lat: place.lat, lng: place.lng }}
      pixelOffset={[0, -28]}
      onCloseClick={() => setSelectedId(null)}
    >
      <div className="info-window">
        <div className="info-window__row">
          <div className="info-window__name">{place.name}</div>
          {isAdmin && (
            <button className="list-row__edit" onClick={() => onEdit(place)} aria-label={`Edit ${place.name}`}>
              <svg width="14" height="14" viewBox="0 0 16 16" fill="none">
                <path d="M11.5 2.5l2 2L5 13l-2.5.5.5-2.5 8.5-8.5z" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" />
              </svg>
            </button>
          )}
        </div>

        <div className="info-window__facts">
          {[
            place.cuisine ? shortCuisineLabel(place.cuisine) : null,
            place.priceLevel ? '$'.repeat(place.priceLevel) : null,
            place.googleRating != null
              ? `★ ${place.googleRating.toFixed(1)}${place.googleRatingCount != null ? ` (${place.googleRatingCount.toLocaleString()})` : ''}`
              : null,
          ].filter(Boolean).join('  ·  ')}
        </div>

        {(place.neighborhood || place.hasBeenTo || place.closed) && (
          <div className="info-window__row">
            <span className="info-window__neighborhood">{place.neighborhood}</span>
            {place.closed && <span className="info-window__badge info-window__badge--closed">🪦 Closed</span>}
            {place.hasBeenTo && <span className="info-window__badge">Visited</span>}
          </div>
        )}

        <div className="info-window__row">
          {place.weekdayHours && place.weekdayHours.length > 0 ? (
            <span className="info-window__hours">
              {place.weekdayHours[new Date().getDay() === 0 ? 6 : new Date().getDay() - 1]}
            </span>
          ) : (
            <span className="info-window__hours info-window__hours--unknown">Hours unknown</span>
          )}
          {place.placeId && (
            <a
              // Documented Google Maps URL scheme for linking to a specific
              // place by ID - the informal "?q=place_id:X" form gets mangled
              // (treated as literal search text) when the native Maps app
              // intercepts the link on mobile.
              href={`https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(place.name)}&query_place_id=${place.placeId}`}
              target="_blank"
              rel="noopener noreferrer"
              className="info-window__rating-link"
            >
              Google reviews
            </a>
          )}
        </div>

        {place.notes && (
          <div className="info-window__notes">{place.notes}</div>
        )}
      </div>
    </InfoWindow>
  );
}

export default function MapView({ places, isAdmin, onEdit }: Props) {
  return (
    <div className="map-container">
      <APIProvider apiKey={import.meta.env.VITE_GOOGLE_MAPS_API_KEY}>
        <GoogleMap
          defaultCenter={NYC_CENTER}
          defaultZoom={INITIAL_ZOOM}
          mapId={import.meta.env.VITE_GOOGLE_MAPS_MAP_ID}
          renderingType={RenderingType.VECTOR}
          tilt={0}
          gestureHandling="greedy"
          disableDefaultUI={false}
          mapTypeControl={false}
          streetViewControl={false}
          rotateControl={false}
          fullscreenControl={false}
          clickableIcons={false}
          style={{ width: '100%', height: '100%' }}
        >
          <Markers places={places} isAdmin={isAdmin} onEdit={onEdit} />
        </GoogleMap>
      </APIProvider>
    </div>
  );
}
