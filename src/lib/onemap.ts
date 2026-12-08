import { estimateWalkMinutes, haversine } from "./utils";
import type { WalkingRoute } from "@/types";

/**
 * OneMap SG — free walking-route distances and times for Singapore.
 *
 * Straight-line distance understates a real walk (buildings, crossings,
 * overhead bridges), so where OneMap is configured the numbers get noticeably
 * more honest. Where it is not, everything still works on haversine estimates.
 */

const TOKEN_URL = "https://www.onemap.gov.sg/api/auth/post/getToken";
const ROUTE_URL = "https://www.onemap.gov.sg/api/public/routingsvc/route";
const SEARCH_URL = "https://www.onemap.gov.sg/api/common/elastic/search";

const TOKEN_TTL_MS = 72 * 60 * 60 * 1000; // OneMap tokens last 3 days.
const TOKEN_REFRESH_EARLY_MS = 12 * 60 * 60 * 1000; // Refresh with 12h to spare.

interface TokenCache {
  token: string;
  expiresAt: number;
}

const globalCache = globalThis as typeof globalThis & {
  __jioOneMapToken?: TokenCache | null;
  __jioOneMapCalls?: number[];
};

export function clearTokenCache(): void {
  globalCache.__jioOneMapToken = null;
}

export function hasOneMapCredentials(): boolean {
  return Boolean(process.env.ONEMAP_EMAIL && process.env.ONEMAP_PASSWORD);
}

export async function getToken(): Promise<string | null> {
  const cached = globalCache.__jioOneMapToken;
  if (cached && cached.expiresAt > Date.now()) return cached.token;

  const email = process.env.ONEMAP_EMAIL;
  const password = process.env.ONEMAP_PASSWORD;
  if (!email || !password) return null;

  try {
    const response = await fetch(TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, password }),
    });
    if (!response.ok) return null;

    const json = (await response.json()) as { access_token?: string };
    if (!json.access_token) return null;

    globalCache.__jioOneMapToken = {
      token: json.access_token,
      expiresAt: Date.now() + TOKEN_TTL_MS - TOKEN_REFRESH_EARLY_MS,
    };
    return json.access_token;
  } catch {
    return null;
  }
}

/**
 * Sliding-window throttle. OneMap allows 200 calls a minute; the walk-time
 * enrichment script would blow straight past that without this.
 */
export async function throttledCall<T>(
  fn: () => Promise<T>,
  maxPerMin = 200
): Promise<T> {
  const calls = globalCache.__jioOneMapCalls ?? [];
  globalCache.__jioOneMapCalls = calls;

  const now = Date.now();
  // Drop anything that has fallen out of the 60-second window.
  while (calls.length > 0 && now - calls[0] > 60000) calls.shift();

  if (calls.length >= maxPerMin) {
    const waitMs = 60000 - (now - calls[0]) + 50;
    await new Promise((resolve) => setTimeout(resolve, waitMs));
    return throttledCall(fn, maxPerMin);
  }

  calls.push(Date.now());
  return fn();
}

/** Decode a Google-encoded polyline into [lat, lng] pairs. */
export function decodePolyline(
  encoded: string,
  precision = 5
): [number, number][] {
  const coordinates: [number, number][] = [];
  const factor = Math.pow(10, precision);

  let index = 0;
  let lat = 0;
  let lng = 0;

  while (index < encoded.length) {
    let result = 1;
    let shift = 0;
    let b: number;

    do {
      b = encoded.charCodeAt(index++) - 63 - 1;
      result += b << shift;
      shift += 5;
    } while (b >= 0x1f);
    lat += result & 1 ? ~(result >> 1) : result >> 1;

    result = 1;
    shift = 0;
    do {
      b = encoded.charCodeAt(index++) - 63 - 1;
      result += b << shift;
      shift += 5;
    } while (b >= 0x1f);
    lng += result & 1 ? ~(result >> 1) : result >> 1;

    coordinates.push([lat / factor, lng / factor]);
  }

  return coordinates;
}

export interface LatLng {
  lat: number;
  lng: number;
}

/** Haversine fallback, shaped like a route so callers need no special case. */
export function haversineRoute(from: LatLng, to: LatLng): WalkingRoute {
  const distance = haversine(from.lat, from.lng, to.lat, to.lng);
  return {
    distance_m: Math.round(distance),
    walk_minutes: estimateWalkMinutes(distance),
    polyline: [
      [from.lat, from.lng],
      [to.lat, to.lng],
    ],
    source: "haversine",
  };
}

interface OneMapRouteResponse {
  route_summary?: { total_distance?: number; total_time?: number };
  route_geometry?: string;
}

/**
 * Walking route between two points.
 *
 * Retries once on a 401, since the most likely cause is a token that expired
 * earlier than we expected. Any other failure degrades to haversine rather
 * than surfacing an error — a slightly wrong walk time beats a broken page.
 */
export async function getWalkingRoute(
  from: LatLng,
  to: LatLng
): Promise<WalkingRoute> {
  if (!hasOneMapCredentials()) return haversineRoute(from, to);

  const attempt = async (token: string): Promise<Response> => {
    const url =
      `${ROUTE_URL}?start=${from.lat},${from.lng}` +
      `&end=${to.lat},${to.lng}&routeType=walk`;
    return fetch(url, { headers: { Authorization: `Bearer ${token}` } });
  };

  try {
    let token = await getToken();
    if (!token) return haversineRoute(from, to);

    let response = await throttledCall(() => attempt(token as string));

    if (response.status === 401) {
      clearTokenCache();
      token = await getToken();
      if (!token) return haversineRoute(from, to);
      response = await throttledCall(() => attempt(token as string));
    }

    if (!response.ok) return haversineRoute(from, to);

    const json = (await response.json()) as OneMapRouteResponse;
    const distance = json.route_summary?.total_distance;
    if (typeof distance !== "number") return haversineRoute(from, to);

    const seconds = json.route_summary?.total_time;
    const minutes =
      typeof seconds === "number" && seconds > 0
        ? Math.max(1, Math.round(seconds / 60))
        : estimateWalkMinutes(distance);

    return {
      distance_m: Math.round(distance),
      walk_minutes: minutes,
      polyline: json.route_geometry
        ? decodePolyline(json.route_geometry)
        : undefined,
      source: "onemap",
    };
  } catch {
    return haversineRoute(from, to);
  }
}

export interface GeocodeResult {
  lat: number;
  lng: number;
  /** The building/address OneMap resolved this to, for display/confirmation. */
  address: string;
}

interface OneMapSearchResult {
  SEARCHVAL?: string;
  BLK_NO?: string;
  ROAD_NAME?: string;
  BUILDING?: string;
  ADDRESS?: string;
  POSTAL?: string;
  LATITUDE?: string;
  LONGITUDE?: string;
}

interface OneMapSearchResponse {
  found?: number;
  results?: OneMapSearchResult[];
}

async function searchOneMap(searchVal: string): Promise<GeocodeResult | null> {
  const url =
    `${SEARCH_URL}?searchVal=${encodeURIComponent(searchVal)}` +
    `&returnGeom=Y&getAddrDetails=Y&pageNum=1`;

  // Per third-party documentation of OneMap's current Search API (not
  // independently confirmed against OneMap's own docs, which this codebase
  // has no network access to check — see `geocodeAddress`'s doc comment
  // below for the caveat), it requires the same bearer-token auth the
  // routing API already needs here. If accurate, that's the real root
  // cause behind an "every address I try fails, regardless of how it's
  // written" report: no amount of query-variant retrying could ever fix a
  // request that gets rejected before the query string is even looked at.
  // Reuses the exact token the routing functions above already fetch/cache,
  // rather than a second auth path.
  const token = await getToken();
  if (!token) {
    console.log(
      "[onemap] searching with no token — OneMap's Search API now requires one; " +
        "set ONEMAP_EMAIL/ONEMAP_PASSWORD or every search will keep failing regardless of the address."
    );
  }

  const headers: Record<string, string> = {
    Accept: "application/json",
    // A plain server-side fetch carries no User-Agent at all by default,
    // which some government endpoints quietly treat differently from a real
    // browser request — cheap to rule out, so always sent.
    "User-Agent":
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  };
  if (token) headers.Authorization = `Bearer ${token}`;

  const response = await fetch(url, { headers });
  if (!response.ok) {
    console.log(`[onemap] search fetch returned ${response.status} for "${searchVal}"`);
    return null;
  }

  const json = (await response.json()) as OneMapSearchResponse;
  // The first result isn't always the usable one (occasionally a geometry-
  // less stub sorts ahead of a real match) — take the first that actually
  // carries coordinates rather than giving up on `results[0]` alone.
  const top = json.results?.find((r) => r.LATITUDE && r.LONGITUDE);
  if (!top?.LATITUDE || !top?.LONGITUDE) return null;

  const lat = Number(top.LATITUDE);
  const lng = Number(top.LONGITUDE);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;

  return {
    lat,
    lng,
    address: top.ADDRESS || [top.BLK_NO, top.ROAD_NAME].filter(Boolean).join(" ") || searchVal,
  };
}

/**
 * Strips a unit/floor marker ("#01-54", "#B1-23") and anything in
 * parentheses from a free-form address. OneMap's road/block index has no
 * notion of a unit number at all, so leaving one in only gives its elastic
 * search more noise to trip over — distinct from the postal code, which the
 * index is built around and matches reliably on its own.
 */
function stripUnitMarkers(input: string): string {
  return input
    .replace(/#\s*[a-z0-9]+\s*-\s*[a-z0-9]+/gi, "")
    .replace(/\([^)]*\)/g, "")
    .replace(/\s+,/g, ",")
    .replace(/\s*,\s*,+/g, ",")
    .replace(/\s{2,}/g, " ")
    .trim()
    .replace(/^,+|,+$/g, "")
    .trim();
}

/**
 * Every search string worth trying for one input address, broadest/most
 * reliable first, deduplicated. A single raw-string search is exactly what
 * used to run here, and it fails more often than the address itself being
 * genuinely unindexed would predict — a full address pasted from Google or
 * Apple Maps (e.g. "NYO Pasta, 93 Lor 4 Toa Payoh, #01-54, Singapore
 * 310093") opens with a business-name prefix OneMap's own index has no
 * entry for, carries a unit number its road/block index doesn't model, and
 * sometimes the comma-separated pieces alone trip up its elastic search —
 * any one of which can come back empty even though the building is
 * genuinely indexed under its own block number and road name. Each variant
 * below only narrows the input, never invents one, so a bare postal code —
 * the single most reliable query this index takes — is still tried first
 * whenever the input carries one.
 */
export function searchVariants(input: string): string[] {
  const trimmed = input.trim();
  const variants: string[] = [];
  const add = (candidate: string) => {
    const t = candidate.trim();
    if (t && !variants.includes(t)) variants.push(t);
  };

  const postalCode = extractPostalCode(trimmed);
  if (postalCode) add(postalCode);

  const cleaned = stripUnitMarkers(trimmed);
  add(cleaned);
  add(trimmed);

  // The real block/road/postal address usually starts right after a leading
  // "<business name>, " segment OneMap's index has nothing to match against.
  const commaIndex = cleaned.indexOf(",");
  if (commaIndex > -1) add(cleaned.slice(commaIndex + 1));

  return variants;
}

/** Matches a 6-digit Singapore postal code, optionally prefixed with a
 *  leading "S" directly against the digits (the common "S018981" display
 *  notation, no space) — see `extractPostalCode`'s own doc comment for why
 *  that prefix needs its own handling. */
const POSTAL_CODE_RE = /\bS?(\d{6})\b/i;

/**
 * Pulls a bare 6-digit Singapore postal code out of a free-form address, or
 * `null` if none is present. Exported and tested on its own (unlike the
 * network-calling functions below, which this file leaves untested by
 * existing convention) because it's a real, previously-silent bug surface:
 * a plain `\b\d{6}\b` misses the common "S018981" notation entirely — S and
 * the first digit are both word characters, so there's no `\b` boundary
 * between them for the regex to anchor on, and the whole match fails
 * without a hint. Always returns the bare digits, never the S prefix —
 * OneMap's index wants the plain code, not the display form.
 */
export function extractPostalCode(input: string): string | null {
  const match = input.match(POSTAL_CODE_RE);
  return match ? match[1] : null;
}

/**
 * Turns an address or postal code into coordinates, so adding a place never
 * requires typing latitude/longitude by hand.
 *
 * This used to be documented here as "OneMap's public search endpoint — no
 * auth token needed, unlike routing." Third-party documentation of OneMap's
 * current Search API describes it as requiring the same bearer-token auth
 * the routing API already needs — this codebase has no network access to
 * check that directly against OneMap's own docs, so take it as the most
 * likely explanation, not a confirmed one. If accurate, it's the real root
 * cause behind an "every address I try fails, no matter how I write it"
 * report: a raw-string parsing issue would only ever explain *some*
 * addresses failing, never literally all of them regardless of formatting.
 * `searchOneMap` now fetches and sends that token the same way the routing
 * functions above do — without ONEMAP_EMAIL/ONEMAP_PASSWORD configured,
 * every search still can't work, the same as before this change, except it
 * now logs exactly why instead of failing silently. Configuring those two
 * env vars (see "OneMap (optional)" below) is the one thing address
 * geocoding actually needs that routing/walk-times don't strictly require
 * (they degrade to a haversine estimate without it; geocoding has no
 * equivalent fallback of its own beyond the map pin-drop/manual-coordinates
 * UI in `PlaceForm`).
 *
 * Tries every variant `searchVariants` derives from the input, in order,
 * and returns the first one that resolves — a single raw-string search (the
 * original behaviour here) gives up the moment one framing of the address
 * trips up OneMap's elastic search, even when a plainer framing of the
 * exact same building would have matched fine.
 *
 * Returns `null` only once every variant has come back empty or failed —
 * same "degrade rather than throw" spirit as the rest of this file, and one
 * variant's network error doesn't sink the ones still queued behind it. The
 * caller decides what a fully failed lookup means (ask for a more specific
 * address, fall back to "use my current location", or let the host type
 * coordinates directly).
 */
export async function geocodeAddress(query: string): Promise<GeocodeResult | null> {
  const trimmed = query.trim();
  if (!trimmed) return null;

  for (const variant of searchVariants(trimmed)) {
    try {
      const result = await searchOneMap(variant);
      if (result) return result;
    } catch {
      // Try the next variant — one malformed/rejected query shouldn't sink
      // the rest.
    }
  }

  return null;
}
