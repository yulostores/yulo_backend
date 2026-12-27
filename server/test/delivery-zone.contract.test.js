// Contract tests for the delivery-zone rule: which restaurants a customer's pin can see, and
// which deliver to it.
//
// Datastore-free on purpose (the suite has no Mongo). What can drift, and what these pin:
//
//   * Every restaurant delivers up to one platform radius (DELIVERY_RADIUS_KM). Restaurants no
//     longer set their own (the Store Settings "Delivery logistics" card was removed), and a
//     radius left over on an old document must not be read.
//   * discoveryStages (what a customer SEES) and serviceableStages (what DELIVERS) both gate on
//     PUBLIC_RESTAURANT_FILTER and the discovery radius.
//   * isUsableCoordinatePair must keep rejecting [0, 0], the value a failed location used to
//     be defaulted to.

// First on purpose: fills in the env vars config/env.js demands at import time, which the
// geocoder (and through it the whole service layer) reaches.
import '../test-utils/appHarness.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { DELIVERS_TO_PIN_EXPR, DELIVERY_RADIUS_KM, DISCOVERY_RADIUS_KM } from '../config/delivery.config.js';
import { discoveryStages, serviceableStages } from '../services/restaurant.service.js';
import Restaurant from '../models/Restaurant.js';
import { isUsableCoordinatePair } from '../services/geocode.service.js';
import { PUBLIC_RESTAURANT_FILTER } from '../utils/publicRestaurant.js';

test('discoveryStages: one $geoNear, bounded by the DISCOVERY radius, gated on public visibility', () => {
  const stages = discoveryStages([85.36, 23.99]);

  assert.equal(stages.length, 1, 'discovery is the $geoNear alone — no zone $match');
  const [geoNear] = stages;
  assert.ok(geoNear.$geoNear, '$geoNear must be the first stage');
  assert.deepEqual(geoNear.$geoNear.near, { type: 'Point', coordinates: [85.36, 23.99] });
  assert.equal(geoNear.$geoNear.maxDistance, DISCOVERY_RADIUS_KM * 1000);
  assert.equal(geoNear.$geoNear.distanceField, 'distanceMeters');
  assert.equal(geoNear.$geoNear.spherical, true);
  for (const [k, v] of Object.entries(PUBLIC_RESTAURANT_FILTER)) {
    assert.equal(geoNear.$geoNear.query[k], v, `query keeps ${k}`);
  }
});

test('discovery is 25 km and every restaurant delivers across all of it', () => {
  assert.equal(DISCOVERY_RADIUS_KM, 25);
  assert.equal(DELIVERY_RADIUS_KM, DISCOVERY_RADIUS_KM, 'listed and deliverable can never disagree');
});

test('restaurants have no delivery settings of their own any more', () => {
  assert.equal(Restaurant.schema.path('delivery.radiusKm'), undefined);
  assert.equal(Restaurant.schema.path('delivery'), undefined);
});

test('serviceableStages: discovery plus the platform delivery radius', () => {
  const [geoNear, match] = serviceableStages([85.36, 23.99]);
  assert.deepEqual(geoNear, discoveryStages([85.36, 23.99])[0], 'shares the discovery stage');
  assert.deepEqual(match.$match.$expr, DELIVERS_TO_PIN_EXPR);
});

test('DELIVERS_TO_PIN_EXPR: within the platform radius, whatever an old document still says', () => {
  assert.deepEqual(DELIVERS_TO_PIN_EXPR, { $lte: ['$distanceMeters', DELIVERY_RADIUS_KM * 1000] });
  assert.ok(!JSON.stringify(DELIVERS_TO_PIN_EXPR).includes('$delivery'), 'never reads a per-restaurant radius');
});

test('discoveryStages: string ids in an $in filter are cast (aggregation does not cast them)', () => {
  const [geoNear] = discoveryStages([85.36, 23.99], { _id: { $in: ['664a1b2c3d4e5f6a7b8c9d0e'] } });
  const [id] = geoNear.$geoNear.query._id.$in;
  assert.equal(typeof id, 'object');
  assert.equal(String(id), '664a1b2c3d4e5f6a7b8c9d0e');
});

test('isUsableCoordinatePair rejects the placeholder and malformed points', () => {
  assert.equal(isUsableCoordinatePair([85.3616, 23.9924]), true); // Hazaribagh
  assert.equal(isUsableCoordinatePair([0, 0]), false); // the old silent default
  assert.equal(isUsableCoordinatePair([0, 23.9]), true); // on the meridian is still a place
  assert.equal(isUsableCoordinatePair([181, 10]), false);
  assert.equal(isUsableCoordinatePair([10, 91]), false);
  assert.equal(isUsableCoordinatePair([NaN, 10]), false);
  assert.equal(isUsableCoordinatePair(['85.3', '23.9']), false);
  assert.equal(isUsableCoordinatePair([85.3]), false);
  assert.equal(isUsableCoordinatePair(null), false);
  assert.equal(isUsableCoordinatePair(undefined), false);
});
