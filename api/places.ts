import type { VercelRequest, VercelResponse } from '@vercel/node';
import { jwtVerify } from 'jose';
import { createHash } from 'node:crypto';
import * as fs from 'fs';
import * as path from 'path';
import type { OpenPeriod, Place, PlacesData } from '../src/types';

type Role = 'admin' | 'viewer';
type Snapshot = { body: string; etag: string };

const DATA_PATH = path.join(process.cwd(), 'data', 'places.json');

// Vercel deploys the generated dataset with the function. Reuse compact,
// role-scoped snapshots across requests handled by the same instance.
const snapshots: Partial<Record<Role, Snapshot>> = {};

function packOpenPeriods(periods: OpenPeriod[]): string {
  return periods.map(p => `${p.day}${p.open}${p.close}`).join(',');
}

export function compactPlaceForClient(place: Place): Place {
  // Drop fields never read by the client (address, borough, city) and pack
  // openPeriods into a single string to cut payload size and avoid allocating
  // ~15,000 nested objects during mobile JSON.parse.
  const { address: _a, borough: _b, city: _c, openPeriods, ...rest } = place;
  if (Array.isArray(openPeriods)) {
    return openPeriods.length > 0
      ? { ...rest, openPeriods: packOpenPeriods(openPeriods) }
      : rest;
  }
  return openPeriods ? { ...rest, openPeriods } : rest;
}

export function buildPlacesSnapshot(raw: PlacesData, role: Role): Snapshot {
  const places: Place[] = [];
  for (const place of raw.places) {
    // Viewers cannot access Restaurant Graveyard, so don't ship closed rows.
    if (role !== 'admin' && place.closed) continue;
    places.push(compactPlaceForClient(place));
  }
  const body = JSON.stringify({
    role,
    lastUpdated: raw.lastUpdated,
    places,
  });
  const digest = createHash('sha256').update(body).digest('hex');
  return { body, etag: `W/"${digest}"` };
}

function getSnapshot(role: Role): Snapshot {
  const cached = snapshots[role];
  if (cached) return cached;
  const raw = JSON.parse(fs.readFileSync(DATA_PATH, 'utf-8')) as PlacesData;
  const built = buildPlacesSnapshot(raw, role);
  snapshots[role] = built;
  return built;
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  const token = req.cookies?.auth;
  if (!token) return res.status(401).json({ error: 'Not authenticated' });

  let role: Role;
  try {
    const secret = new TextEncoder().encode(process.env.JWT_SECRET);
    const { payload } = await jwtVerify(token, secret);
    if (payload.role !== 'admin' && payload.role !== 'viewer') {
      return res.status(401).json({ error: 'Stale token, please log in again' });
    }
    role = payload.role;
  } catch {
    return res.status(401).json({ error: 'Invalid token' });
  }

  const snapshot = getSnapshot(role);

  res.setHeader('Cache-Control', 'private, no-cache');
  res.setHeader('Vary', 'Cookie');
  res.setHeader('ETag', snapshot.etag);
  if (req.headers['if-none-match'] === snapshot.etag) return res.status(304).end();

  res.setHeader('Content-Type', 'application/json');
  return res.status(200).send(snapshot.body);
}
