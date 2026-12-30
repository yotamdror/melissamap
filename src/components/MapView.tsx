import { useState, useEffect, useRef } from 'react';
import {
  APIProvider,
  Map as GoogleMap,
  RenderingType,
  useMap,
} from '@vis.gl/react-google-maps';
import type { Place } from '../types';
import { shortCuisineLabel } from '../lib/cuisineLabel';
import { offsetLatLngByPixels } from '../lib/pinGeometry';
import {
  FALLBACK_ICON_ANCHOR,
  FALLBACK_ICON_SIZE,
  PIN_COLORS,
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
  closedOnly: boolean;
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

function MapOverlays({ places, isAdmin, onEdit, closedOnly }: Props) {
  const map = useMap();
  const overlayRef = useRef<PinOverlayController | null>(null);
  const fallbackMarkers = useRef(new Map<string, { place: Place; marker: google.maps.Marker }>());
  const userLocationMarker = useRef<google.maps.Marker | null>(null);
  const placeCardRef = useRef<HTMLElement | null>(null);
  const toastTimer = useRef<number | null>(null);

  const [renderMode, setRenderMode] = useState<RenderMode>('pending');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [locating, setLocating] = useState(false);
  const [locationNotice, setLocationNotice] = useState<string | null>(null);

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

  // Escape closes the open place card.
  useEffect(() => {
    if (!selectedId) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setSelectedId(null);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [selectedId]);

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

  // Cleanup fallback markers, GPS dot, and notice timer on unmount.
  useEffect(() => {
    const entries = fallbackMarkers.current;
    return () => {
      for (const { marker } of entries.values()) {
        google.maps.event.clearInstanceListeners(marker);
        marker.setMap(null);
      }
      entries.clear();
      userLocationMarker.current?.setMap(null);
      userLocationMarker.current = null;
      if (toastTimer.current !== null) window.clearTimeout(toastTimer.current);
    };
  }, [map]);

  function showLocationNotice(message: string) {
    setLocationNotice(message);
    if (toastTimer.current !== null) window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setLocationNotice(null), 4000);
  }

  function handleLocateMe() {
    if (!map || locating) return;
    if (!navigator.geolocation) {
      showLocationNotice('Location is not supported in this browser.');
      return;
    }

    setLocating(true);
    setLocationNotice(null);
    navigator.geolocation.getCurrentPosition(
      pos => {
        setLocating(false);
        const coords = { lat: pos.coords.latitude, lng: pos.coords.longitude };
        if (userLocationMarker.current) {
          userLocationMarker.current.setPosition(coords);
          userLocationMarker.current.setMap(map);
        } else {
          userLocationMarker.current = new google.maps.Marker({
            map,
            position: coords,
            clickable: false,
            zIndex: 9999,
            title: 'Your location',
            icon: {
              path: google.maps.SymbolPath.CIRCLE,
              scale: 7,
              fillColor: '#0A84FF',
              fillOpacity: 1,
              strokeColor: '#FFFFFF',
              strokeWeight: 2.5,
            },
          });
        }
        map.panTo(coords);
        const currentZoom = map.getZoom() ?? INITIAL_ZOOM;
        if (currentZoom < 15) map.setZoom(15);
      },
      err => {
        setLocating(false);
        if (err.code === err.PERMISSION_DENIED) {
          showLocationNotice('Location access denied — enable it in browser settings.');
        } else {
          showLocationNotice('Could not find your location. Try again.');
        }
      },
      { enableHighAccuracy: true, timeout: 8000, maximumAge: 30000 },
    );
  }

  function handleCenterOnPlace(target: Place) {
    if (!map || target.lat == null || target.lng == null) return;
    const currentZoom = map.getZoom() ?? INITIAL_ZOOM;
    const targetZoom = Math.max(currentZoom, 15);
    // On mobile the place card sits across the bottom of the map, so offset the
    // camera center downward by half the card's height to land the pin dead-center
    // in the visible map area above the card.
    const isMobileLayout = window.innerWidth < 768;
    const cardHeight = isMobileLayout ? (placeCardRef.current?.offsetHeight ?? 0) : 0;
    const center = cardHeight > 0
      ? offsetLatLngByPixels(target.lat, target.lng, 0, Math.round(cardHeight / 2), targetZoom)
      : { lat: target.lat, lng: target.lng };
    if (currentZoom < targetZoom) {
      map.setZoom(targetZoom);
    }
    map.panTo(center);
  }

  const place = selectedId ? places.find(p => p.id === selectedId) : null;
  const placeColor = place ? PIN_COLORS[placePinType(place)] : null;
  const todayHours = place?.weekdayHours && place.weekdayHours.length > 0
    ? place.weekdayHours[new Date().getDay() === 0 ? 6 : new Date().getDay() - 1]
    : null;

  return (
    <>
      {locationNotice && (
        <div className="map-toast" role="status">
          {locationNotice}
        </div>
      )}

      <button
        type="button"
        className={`map-locate-btn${locating ? ' map-locate-btn--locating' : ''}${place ? ' map-locate-btn--hidden' : ''}`}
        onClick={handleLocateMe}
        aria-label="Center map on my location"
        title="Near me"
      >
        <svg width="20" height="20" viewBox="0 0 20 20" fill="none" aria-hidden="true">
          <circle cx="10" cy="10" r="3" stroke="currentColor" strokeWidth="1.7" />
          <path d="M10 2.5v2.5M10 15v2.5M2.5 10H5M15 10h2.5" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" />
        </svg>
      </button>

      {!place && (
        <div className="map-legend" aria-label="Pin color legend">
          {closedOnly ? (
            <span className="map-legend__item">
              <span className="map-legend__dot" style={{ background: PIN_COLORS.closed }} />
              Closed
            </span>
          ) : (
            <>
              <span className="map-legend__item">
                <span className="map-legend__dot" style={{ background: PIN_COLORS.restaurant }} />
                Food
              </span>
              <span className="map-legend__item">
                <span className="map-legend__dot" style={{ background: PIN_COLORS.bar }} />
                Bar
              </span>
              <span className="map-legend__item">
                <span className="map-legend__dot" style={{ background: PIN_COLORS.snack }} />
                Snack
              </span>
            </>
          )}
        </div>
      )}

      {place && place.lat != null && place.lng != null && (
        <section ref={placeCardRef} className="place-card" aria-label={place.name}>
          <div className="place-card__header">
            <div className="place-card__title-wrap">
              <span
                className="place-card__dot"
                style={{ background: placeColor ?? PIN_COLORS.restaurant }}
                aria-hidden="true"
              />
              <h2 className="place-card__name">{place.name}</h2>
            </div>
            <div className="place-card__actions">
              {isAdmin && (
                <button
                  type="button"
                  className="place-card__icon-btn"
                  onClick={() => onEdit(place)}
                  aria-label={`Edit ${place.name}`}
                >
                  <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                    <path d="M11.5 2.5l2 2L5 13l-2.5.5.5-2.5 8.5-8.5z" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round" />
                  </svg>
                </button>
              )}
              <button
                type="button"
                className="place-card__icon-btn"
                onClick={() => setSelectedId(null)}
                aria-label="Close place details"
              >
                <svg width="16" height="16" viewBox="0 0 18 18" fill="none" aria-hidden="true">
                  <path d="M4.5 4.5l9 9m0-9l-9 9" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
                </svg>
              </button>
            </div>
          </div>

          <div className="place-card__facts">
            {[
              place.cuisine ? shortCuisineLabel(place.cuisine) : null,
              place.priceLevel ? '$'.repeat(place.priceLevel) : null,
              place.googleRating != null
                ? `★ ${place.googleRating.toFixed(1)}${place.googleRatingCount != null ? ` (${place.googleRatingCount.toLocaleString()})` : ''}`
                : null,
            ].filter(Boolean).join('  ·  ')}
          </div>

          {(place.neighborhood || place.hasBeenTo || place.closed) && (
            <div className="place-card__meta">
              {place.neighborhood && (
                <span className="place-card__neighborhood">{place.neighborhood}</span>
              )}
              <div className="place-card__badges">
                {place.closed && (
                  <span className="place-card__badge place-card__badge--closed">Closed</span>
                )}
                {place.hasBeenTo ? (
                  <span className="place-card__badge place-card__badge--visited">Visited</span>
                ) : (
                  !place.closed && <span className="place-card__badge">Want to try</span>
                )}
              </div>
            </div>
          )}

          <div className={`place-card__hours${todayHours ? '' : ' place-card__hours--unknown'}`}>
            {todayHours ?? 'Hours unknown'}
          </div>

          {place.notes && (
            <p className="place-card__notes">{place.notes}</p>
          )}

          <div className="place-card__footer">
            <button
              type="button"
              className="place-card__center-btn"
              onClick={() => handleCenterOnPlace(place)}
              aria-label={`Center map on ${place.name}`}
            >
              <svg width="16" height="16" viewBox="0 0 20 20" fill="none" aria-hidden="true">
                <circle cx="10" cy="10" r="3" stroke="currentColor" strokeWidth="1.7" />
                <path d="M10 2.5v2.5M10 15v2.5M2.5 10H5M15 10h2.5" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" />
              </svg>
              <span>Center</span>
            </button>
            {place.placeId && (
              <a
                // Documented Google Maps URL scheme for linking to a specific
                // place by ID - the informal "?q=place_id:X" form gets mangled
                // (treated as literal search text) when the native Maps app
                // intercepts the link on mobile.
                href={`https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(place.name)}&query_place_id=${place.placeId}`}
                target="_blank"
                rel="noopener noreferrer"
                className="place-card__cta"
              >
                <span>Open in Google Maps</span>
                <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                  <path d="M6 3.5h6.5V10M12.25 3.75L4 12" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
              </a>
            )}
          </div>
        </section>
      )}
    </>
  );
}

export default function MapView({ places, isAdmin, onEdit, closedOnly }: Props) {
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
          <MapOverlays places={places} isAdmin={isAdmin} onEdit={onEdit} closedOnly={closedOnly} />
        </GoogleMap>
      </APIProvider>
    </div>
  );
}
