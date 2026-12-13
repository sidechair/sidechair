'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { haversineMiles, makeGeocoder } = require('../src/geo');

const json = (body, ok = true) => async () => ({ ok, json: async () => body });

test('distance between Lake Worth Beach and Miami is about 60 miles', () => {
  const d = haversineMiles({ lat: 26.6153, lng: -80.0556 }, { lat: 25.7617, lng: -80.1918 });
  assert.ok(d > 55 && d < 70, `got ${d}`);
  assert.equal(Math.round(haversineMiles({ lat: 1, lng: 1 }, { lat: 1, lng: 1 })), 0);
});

test('a ZIP code becomes coordinates, and bad ZIPs or failed lookups give null', async () => {
  const ok = makeGeocoder(json({ places: [{ latitude: '26.6153', longitude: '-80.0556' }] }));
  assert.deepEqual(await ok.geocodeZip('33460'), { lat: 26.6153, lng: -80.0556 });
  assert.equal(await ok.geocodeZip('abc'), null);
  assert.equal(await makeGeocoder(json({}, false)).geocodeZip('33460'), null);
  assert.equal(await makeGeocoder(async () => { throw new Error('offline'); }).geocodeZip('33460'), null);
});

test('a street address is found first, and the ZIP center is the fallback', async () => {
  const urls = [];
  const fetchFn = async (url) => {
    urls.push(url);
    if (url.includes('census')) return { ok: true, json: async () => ({ result: { addressMatches: [{ coordinates: { x: -80.05, y: 26.61 } }] } }) };
    return { ok: true, json: async () => ({ places: [{ latitude: '26.5', longitude: '-80.1' }] }) };
  };
  const addr = { addressLine: '605 Lake Ave', city: 'Lake Worth Beach', state: 'FL', zip: '33460' };
  assert.deepEqual(await makeGeocoder(fetchFn).geocodeAddress(addr), { lat: 26.61, lng: -80.05 });
  const noMatch = async (url) => (url.includes('census') ? { ok: true, json: async () => ({ result: { addressMatches: [] } }) } : { ok: true, json: async () => ({ places: [{ latitude: '26.5', longitude: '-80.1' }] }) });
  assert.deepEqual(await makeGeocoder(noMatch).geocodeAddress(addr), { lat: 26.5, lng: -80.1 });
});
