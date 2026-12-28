// Small distance helpers on plain {lat, lng} points. Straight-line ("as the crow flies")
// distances are enough for placing test actors and, later, for the ETA estimate.

export interface Point {
  lat: number;
  lng: number;
}

export const EARTH_RADIUS_KM = 6371;
// One degree of latitude is about 111.32 km everywhere on Earth.
const KM_PER_DEGREE_LAT = 111.32;

const toRadians = (degrees: number) => (degrees * Math.PI) / 180;

/** Great-circle distance between two points, in km (the haversine formula). */
export function haversineKm(a: Point, b: Point): number {
  const dLat = toRadians(b.lat - a.lat);
  const dLng = toRadians(b.lng - a.lng);
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRadians(a.lat)) * Math.cos(toRadians(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_RADIUS_KM * Math.asin(Math.sqrt(h));
}

/**
 * A random point at most `maxKm` from `center`, spread evenly over the disc.
 * Taking the distance as maxKm * sqrt(u), not maxKm * u, stops points bunching up near
 * the centre (a ring far out has more area than a ring close in).
 * `random` can be replaced in tests to get fixed results.
 */
export function randomPointNear(center: Point, maxKm: number, random: () => number = Math.random): Point {
  const distanceKm = maxKm * Math.sqrt(random());
  const bearing = 2 * Math.PI * random();
  const dLat = (distanceKm * Math.cos(bearing)) / KM_PER_DEGREE_LAT;
  // A degree of longitude gets shorter away from the equator, by cos(latitude).
  const dLng = (distanceKm * Math.sin(bearing)) / (KM_PER_DEGREE_LAT * Math.cos(toRadians(center.lat)));
  return { lat: center.lat + dLat, lng: center.lng + dLng };
}
