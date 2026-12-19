// Training videos: an admin adds YouTube links (any form of link, checked with YouTube), edits,
// hides, reorders and removes them; riders see the active ones in order and which they've watched.
// In-memory MongoDB, YouTube faked.

import test, { after, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { startMemoryMongo } from '../test-utils/memoryMongo.mjs';

const { startTestServer } = await import('../test-utils/appHarness.mjs');
const { generateTokens, generatePartnerTokens } = await import('../services/auth.service.js');
const { __setYoutubeLookupForTests, youtubeIdFrom } = await import('../utils/youtube.js');
const { default: User } = await import('../models/User.js');
const { default: AdminRole } = await import('../models/AdminRole.js');
const { default: DeliveryPartner } = await import('../models/DeliveryPartner.js');
const { default: TrainingVideo } = await import('../models/TrainingVideo.js');

const A = '/api/admin/delivery-partners/training-videos';
const P = '/api/partner/training/videos';
const ID = ['aaaaaaaaaa1', 'bbbbbbbbbb2', 'cccccccccc3'];

let mongo;
let srv;
let admin;
let rider;
before(async () => {
  mongo = await startMemoryMongo();
  srv = await startTestServer();
});
after(async () => {
  __setYoutubeLookupForTests(undefined);
  await srv?.close();
  await mongo?.stop();
});
beforeEach(async () => {
  await mongo.clear();
  await TrainingVideo.syncIndexes();
  __setYoutubeLookupForTests(async (id) => ({ state: 'ok', title: `YouTube ${id}` }));
  admin = await User.create({ name: 'Admin', email: 'admin@test.local', role: 'admin' });
  rider = await DeliveryPartner.create({ phone: '9111111111', fullName: 'Ravi' });
});

const auth = (token) => ({ authorization: `Bearer ${token}` });
const asAdmin = (method, path = '', body) =>
  srv.request(method, `${A}${path}`, { headers: auth(generateTokens(admin._id, 'admin').accessToken), body });
const asRider = (method, path = '') => srv.request(method, `${P}${path}`, { headers: auth(generatePartnerTokens(rider._id).accessToken) });
const add = async (id, extra = {}) => (await asAdmin('POST', '', { url: `https://youtu.be/${id}`, ...extra })).body.data.video;

test('every form of YouTube link gives the video id; anything else gives none', () => {
  const id = 'M7lc1UVf-VE';
  for (const link of [
    `https://www.youtube.com/watch?v=${id}`,
    `https://www.youtube.com/watch?list=PL1&v=${id}&t=30s`,
    `https://youtu.be/${id}?si=abc`,
    `youtu.be/${id}`,
    `  https://m.youtube.com/watch?v=${id} `,
    `https://youtube.com/shorts/${id}?feature=share`,
    `https://www.youtube.com/live/${id}`,
    `https://www.youtube.com/embed/${id}`,
  ])
    assert.equal(youtubeIdFrom(link), id, link);
  for (const bad of ['', null, 'hello', id, 'https://vimeo.com/123', `https://evil.com/watch?v=${id}`, `https://youtube.com.evil.com/watch?v=${id}`, 'https://youtube.com/@yulo', 'https://youtube.com/watch?v=short', `https://youtu.be/${id}"><script>`])
    assert.equal(youtubeIdFrom(bad), null, String(bad));
});

test('add, edit, hide, reorder and remove; riders see active videos in order', async () => {
  const one = await add(ID[0]);
  assert.equal(one.title, `YouTube ${ID[0]}`, 'a blank title uses YouTube’s');
  const two = await add(ID[1], { title: 'Bag hygiene', description: 'Seal checks' });
  const three = await add(ID[2], { title: 'Going online' });

  let list = (await asRider('GET')).body.data.videos;
  assert.deepEqual(list.map((v) => v.youtubeId), ID);
  assert.deepEqual(list[1], { id: two._id, title: 'Bag hygiene', description: 'Seal checks', youtubeId: ID[1], watched: false });

  const moved = await asAdmin('PUT', '/order', { ids: [three._id, one._id, two._id] });
  assert.equal(moved.status, 200, JSON.stringify(moved.body));
  assert.equal((await asAdmin('PUT', '/order', { ids: [three._id, one._id] })).body.code, 'LIST_CHANGED');
  assert.equal((await asAdmin('PUT', '/order', { ids: [three._id, three._id, one._id] })).body.code, 'LIST_CHANGED');

  assert.equal((await asAdmin('PATCH', `/${one._id}`, { isActive: false, title: 'App basics' })).body.data.video.title, 'App basics');
  list = (await asRider('GET')).body.data.videos;
  assert.deepEqual(list.map((v) => v.title), ['Going online', 'Bag hygiene']);
  assert.equal((await asAdmin('GET')).body.data.videos.length, 3, 'the admin still sees the hidden one');

  assert.equal((await asAdmin('DELETE', `/${three._id}`)).status, 200);
  assert.deepEqual((await asRider('GET')).body.data.videos.map((v) => v.title), ['Bag hygiene']);
  assert.equal((await asAdmin('DELETE', `/${three._id}`)).status, 404);
});

test('links riders could not play are refused with the reason; YouTube being down does not block', async () => {
  const code = async (body) => (await asAdmin('POST', '', body)).body.code;
  assert.equal(await code({ url: 'https://vimeo.com/1' }), 'INVALID_YOUTUBE_LINK');
  const url = `https://youtu.be/${ID[0]}`;
  __setYoutubeLookupForTests(async () => ({ state: 'missing' }));
  assert.equal(await code({ url }), 'VIDEO_NOT_FOUND');
  __setYoutubeLookupForTests(async () => ({ state: 'blocked' }));
  assert.equal(await code({ url }), 'VIDEO_NOT_PLAYABLE');
  __setYoutubeLookupForTests(async () => {
    throw new Error('offline');
  });
  assert.equal(await code({ url }), 'TITLE_REQUIRED');
  assert.equal((await asAdmin('POST', '', { url, title: 'Safety' })).status, 201);
  assert.equal(await code({ url: `https://www.youtube.com/watch?v=${ID[0]}`, title: 'Again' }), 'VIDEO_ALREADY_ADDED');
});

test('watched is per rider, recorded once, and cleared when the video is swapped', async () => {
  const one = await add(ID[0]);
  assert.equal((await asRider('POST', `/${one._id}/watched`)).body.data.videos[0].watched, true);
  await asRider('POST', `/${one._id}/watched`);
  assert.equal((await DeliveryPartner.findById(rider._id).lean()).training.watchedVideos.length, 1);

  await asAdmin('PATCH', `/${one._id}`, { title: 'Renamed', url: `https://youtu.be/${ID[0]}` });
  assert.equal((await asRider('GET')).body.data.videos[0].watched, true, 'a new title keeps it');
  await asAdmin('PATCH', `/${one._id}`, { url: `https://youtu.be/${ID[1]}` });
  assert.equal((await asRider('GET')).body.data.videos[0].watched, false);

  assert.equal((await asRider('POST', '/not-an-id/watched')).status, 400);
  assert.equal((await asRider('POST', `/${rider._id}/watched`)).status, 404);
});

test('only admins with the Delivery Partners page manage videos', async () => {
  const member = async (phone, sections) => {
    const role = await AdminRole.create({ name: `Role ${phone}`, sections });
    const user = await User.create({ name: 'M', phone, role: 'admin_member', adminRoleId: role._id });
    return (await srv.get(A, auth(generateTokens(user._id, 'admin_member').accessToken))).status;
  };
  assert.equal(await member('9000000101', ['delivery_partners']), 200);
  assert.equal(await member('9000000102', ['tickets']), 403);
  assert.equal((await srv.get(A, auth(generatePartnerTokens(rider._id).accessToken))).status, 401);
  assert.equal((await srv.get(P)).status, 401);
});
