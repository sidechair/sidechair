'use strict';

// Turns addresses and ZIP codes into coordinates so professionals can search for chairs near them,
// and measures distance. Lookups use two free services that need no account: the U.S. Census
// geocoder (street addresses) and Zippopotam (ZIP codes). A lookup that fails returns null instead
// of an error, so a slow or offline service never blocks saving a suite or browsing.

const EARTH_MILES = 3958.8;

function haversineMiles(a, b) {
  const rad = (d) => (d * Math.PI) / 180;
  const dLat = rad(b.lat - a.lat);
  const dLng = rad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_MILES * Math.asin(Math.min(1, Math.sqrt(h)));
}

const validPoint = (lat, lng) => Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180;

function makeGeocoder(fetchFn, { timeoutMs = 4000 } = {}) {
  async function getJson(url) {
    const res = await fetchFn(url, { signal: AbortSignal.timeout(timeoutMs), headers: { Accept: 'application/json' } });
    if (!res.ok) return null;
    return res.json();
  }

  async function geocodeZip(zip) {
    const five = String(zip || '').slice(0, 5);
    if (!/^\d{5}$/.test(five)) return null;
    try {
      const body = await getJson(`https://api.zippopotam.us/us/${five}`);
      const place = body && body.places && body.places[0];
      if (!place) return null;
      const lat = Number(place.latitude);
      const lng = Number(place.longitude);
      return validPoint(lat, lng) ? { lat, lng } : null;
    } catch (err) {
      return null;
    }
  }

  // Street address first; the ZIP code's center when the address is not found.
  async function geocodeAddress({ addressLine, city, state, zip }) {
    try {
      const address = encodeURIComponent(`${addressLine}, ${city}, ${state} ${zip}`);
      const body = await getJson(`https://geocoding.geo.census.gov/geocoder/locations/onelineaddress?address=${address}&benchmark=Public_AR_Current&format=json`);
      const match = body && body.result && body.result.addressMatches && body.result.addressMatches[0];
      if (match && match.coordinates) {
        const lat = Number(match.coordinates.y);
        const lng = Number(match.coordinates.x);
        if (validPoint(lat, lng)) return { lat, lng };
      }
    } catch (err) {
      // fall through to the ZIP code
    }
    return geocodeZip(zip);
  }

  return { geocodeZip, geocodeAddress };
}

module.exports = { haversineMiles, makeGeocoder, validPoint };
