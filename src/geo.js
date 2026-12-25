import { CITY_SPEED_KMH, MIN_TRAVEL_MIN } from './config.js';

const R = 6371; // km

export function haversineKm(a, b) {
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const s =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(s)));
}

export function travelMinutes(km) {
  return Math.max(MIN_TRAVEL_MIN, Math.round((km / CITY_SPEED_KMH) * 60));
}

/**
 * Delivery ETA = restaurant prep time + distance-based travel.
 * This is the single place the ETA rule lives; search filters and tool output both use it.
 */
export function estimateEta(prepTimeMin, from, to) {
  const km = haversineKm(from, to);
  const travel = travelMinutes(km);
  return { distance_km: Number(km.toFixed(2)), travel_min: travel, eta_min: prepTimeMin + travel };
}

export function round1(n) {
  return Math.round(n * 10) / 10;
}
