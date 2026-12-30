import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  PIN_ORIGIN,
  buildMercatorMatrix,
  calibrateMetersPerMercator,
  hitTestPins,
  latLngToOriginMercator,
  offsetLatLngByPixels,
  projectMercatorToScreen,
  sortPinsForDraw,
} from '../src/lib/pinGeometry.ts';
import { isOpenNow, packOpenPeriods } from '../src/lib/openNow.ts';
import { buildPlacesSnapshot } from '../api/places.ts';
import type { OpenPeriod, Place, PlacesData } from '../src/types.ts';

function makePlace(overrides: Partial<Place> = {}): Place {
  return {
    id: 'test-place',
    name: 'Test Spot',
    hasBeenTo: false,
    isRestaurant: true,
    isSnacksDessert: false,
    isBar: false,
    notes: '',
    neighborhood: 'West Village',
    borough: 'Manhattan',
    city: 'New York City',
    address: '123 Bleecker St, New York, NY',
    lat: 40.73,
    lng: -74.0,
    ...overrides,
  };
}

describe('pinGeometry WebGL math and hit-testing', () => {
  it('calibrates meters-per-Mercator accurately from ENU matrices', () => {
    // Simulate a Google Maps ENU matrix at PIN_ORIGIN with an arbitrary Earth radius
    // and perspective scale to verify calibration is invariant to both.
    const trueMetersPerMercator = 30_412_345.67;
    const scaleX = 2 / 5000; // 5000m across NDC width
    const scaleY = 2 / 5000;
    const deltaLng = 0.01;
    const metersEast = (deltaLng / 360) * trueMetersPerMercator;

    const m0 = new Float64Array([
      scaleX, 0, 0, 0,
      0, scaleY, 0, 0,
      0, 0, 1, 0,
      0.1, -0.2, 0, 1,
    ]);
    const mEast = new Float64Array(m0);
    mEast[12] = m0[12] + metersEast * scaleX;

    const calibrated = calibrateMetersPerMercator(m0, mEast, deltaLng);
    assert.ok(Math.abs(calibrated - trueMetersPerMercator) < 1e-3);

    const out = new Float32Array(16);
    buildMercatorMatrix(m0, calibrated, out);
    const [dx, dy] = latLngToOriginMercator(PIN_ORIGIN.lat, PIN_ORIGIN.lng + deltaLng);
    const screen = projectMercatorToScreen(dx, dy, out, 400, 800);
    assert.ok(screen);
    const expectedX = ((mEast[12] * 0.5 + 0.5) * 400);
    const expectedY = ((0.5 - mEast[13] * 0.5) * 800);
    assert.ok(Math.abs(screen[0] - expectedX) < 0.01);
    assert.ok(Math.abs(screen[1] - expectedY) < 0.01);
  });

  it('hitTestPins prioritizes top-most exact pin hit and supports mobile touch slop', () => {
    // Identity-like matrix mapping dx=0,dy=0 to center (200, 400) in a 400x800 viewport.
    const matrix = new Float32Array([
      2 / 0.002, 0, 0, 0,
      0, 2 / 0.004, 0, 0,
      0, 0, 1, 0,
      0, 0, 0, 1,
    ]);
    const backPin = { item: 'back', dx: 0, dy: 0 };
    const frontPin = { item: 'front', dx: 0, dy: 0 };
    const sidePin = { item: 'side', dx: 0.0005, dy: 0 }; // screen x = 300, y = 400

    // Overlapping pins: top-most (last in array) wins exact tap inside visual pin body (y = 385).
    assert.equal(hitTestPins([backPin, frontPin, sidePin], 200, 385, matrix, 400, 800, 10), 'front');

    // Grazing tap 6px outside sidePin's right edge (300 + 11 + 6 = 317, center y = 386) still hits with touch slop.
    assert.equal(hitTestPins([backPin, sidePin], 317, 386, matrix, 400, 800, 10), 'side');

    // Same grazing tap misses when touchSlop is 0 (desktop hover cursor).
    assert.equal(hitTestPins([backPin, sidePin], 317, 386, matrix, 400, 800, 0), null);

    // Tap far from all pins returns null.
    assert.equal(hitTestPins([backPin, sidePin], 50, 50, matrix, 400, 800, 10), null);
  });

  it('sortPinsForDraw orders want-to-go behind visited, north behind south, and selected last', () => {
    const northVisited = makePlace({ id: 'nv', hasBeenTo: true, lat: 40.78 });
    const southVisited = makePlace({ id: 'sv', hasBeenTo: true, lat: 40.71 });
    const wantSelected = makePlace({ id: 'ws', hasBeenTo: false, lat: 40.79 });
    const wantPlain = makePlace({ id: 'wp', hasBeenTo: false, lat: 40.72 });

    const sorted = sortPinsForDraw([southVisited, wantSelected, northVisited, wantPlain], 'ws');
    assert.deepEqual(sorted.map(p => p.id), ['wp', 'nv', 'sv', 'ws']);
  });

  it('offsetLatLngByPixels shifts camera south for positive dyPx so pin sits above bottom card', () => {
    const shifted = offsetLatLngByPixels(40.703, -73.922, 0, 120, 15);
    assert.ok(shifted.lat < 40.703, 'positive dyPx moves camera center south');
    assert.ok(Math.abs(shifted.lng - -73.922) < 1e-9, 'zero dxPx preserves longitude');
    const back = offsetLatLngByPixels(shifted.lat, shifted.lng, 0, -120, 15);
    assert.ok(Math.abs(back.lat - 40.703) < 1e-6, 'inverse offset recovers original latitude');
  });
});

describe('openNow packed openPeriods compatibility', () => {
  it('matches OpenPeriod[] identically across daytime and overnight hours', () => {
    const periods: OpenPeriod[] = [
      { day: 5, open: '1700', close: '0200' }, // Fri 5pm - Sat 2am
      { day: 6, open: '1100', close: '1500' }, // Sat 11am - 3pm
    ];
    const packed = packOpenPeriods(periods);
    assert.equal(packed, '517000200,611001500');

    const cases = [
      new Date(2026, 4, 1, 16, 59), // Fri 16:59 -> closed
      new Date(2026, 4, 1, 17, 0),  // Fri 17:00 -> open
      new Date(2026, 4, 2, 1, 30),  // Sat 01:30 -> open (overnight)
      new Date(2026, 4, 2, 2, 0),   // Sat 02:00 -> closed
      new Date(2026, 4, 2, 12, 0),  // Sat 12:00 -> open
      new Date(2026, 4, 2, 15, 0),  // Sat 15:00 -> closed
    ];
    const expected = [false, true, true, false, true, false];

    cases.forEach((date, i) => {
      assert.equal(isOpenNow(periods, date), expected[i], `array case ${i}`);
      assert.equal(isOpenNow(packed, date), expected[i], `packed case ${i}`);
    });
  });
});

describe('api/places compact role-scoped snapshots', () => {
  it('strips unused fields, packs openPeriods, and hides closed places from viewers', () => {
    const raw: PlacesData = {
      lastUpdated: '2026-12-30T00:00:00Z',
      places: [
        makePlace({
          id: 'open-spot',
          openPeriods: [{ day: 1, open: '0900', close: '1700' }],
        }),
        makePlace({
          id: 'closed-spot',
          closed: true,
        }),
      ],
    };

    const viewerSnap = buildPlacesSnapshot(raw, 'viewer');
    const adminSnap = buildPlacesSnapshot(raw, 'admin');

    assert.notEqual(viewerSnap.etag, adminSnap.etag);

    const viewerBody = JSON.parse(viewerSnap.body) as PlacesData;
    const adminBody = JSON.parse(adminSnap.body) as PlacesData;

    assert.equal(viewerBody.role, 'viewer');
    assert.equal(viewerBody.places.length, 1);
    assert.equal(viewerBody.places[0].id, 'open-spot');
    assert.equal(viewerBody.places[0].openPeriods, '109001700');
    assert.equal('address' in viewerBody.places[0], false);
    assert.equal('borough' in viewerBody.places[0], false);
    assert.equal('city' in viewerBody.places[0], false);

    assert.equal(adminBody.role, 'admin');
    assert.equal(adminBody.places.length, 2);
  });
});
