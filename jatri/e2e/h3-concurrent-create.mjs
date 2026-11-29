// Loopback-only HTTP fixture: isolated MongoDB, fictional routes, no real riders.
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { encode } from "next-auth/jwt";
const uri = process.env.H3_TEST_URI;
const origin = process.env.H3_TEST_ORIGIN;
assert.match(uri ?? "", /^mongodb:\/\/127\.0\.0\.1:\d+\/jaatri_h3_fixture_[a-z0-9]+\?replicaSet=jaatriFixture$/);
assert.match(origin ?? "", /^http:\/\/127\.0\.0\.1:\d+$/);
const db = await new mongoose.mongo.MongoClient(uri).connect();
try {
  const store = db.db();
  assert.equal((await store.admin().command({ hello: 1 })).setName, "jaatriFixture");
  const users = store.collection("users");
  const fleet = store.collection("vehicles");
  const bookings = store.collection("bookings");
  const salt = "authjs.session-token";
  async function account(role, label, location) {
    const _id = new mongoose.Types.ObjectId();
    const email = `${_id}@fixture.invalid`;
    await users.insertOne({
      _id, email, role, name: label, mobileNumber: "9999913333", isMobileVerified: true,
      ...(location ? { location: { type: "Point", coordinates: location }, isOnline: true,
        vendorStatus: "approved", lastLocationUpdate: new Date(), lastHeartbeat: new Date() } : {}),
    });
    if (location) await fleet.insertOne({ owner: _id, status: "approved", type: "car", isActive: true,
      number: "TEST-" + _id, vehicleModel: "Fixture sedan" });
    const token = await encode({ salt, secret: "local-h3-fixture-only", token: {
      id: String(_id), role, email, name: label, lastRoleCheck: Date.now(),
    } });
    return { _id, headers: { cookie: `${salt}=${token}`, "Content-Type": "application/json" } };
  }
  const drivers = [
    await account("vendor", "Vehicle A", [92.50, 26.60]),
    await account("vendor", "Vehicle B", [92.510, 26.60]),
    await account("vendor", "Vehicle C", [92.521, 26.60]),
  ];
  const riders = [await account("user", "Rider A"), await account("user", "Rider B")];
  const route = { vehicle: "car", pickup: "Fixture pickup", drop: "Fixture drop",
    pickupLat: 26.60, pickupLng: 92.50, dropLat: 26.645, dropLng: 92.54, searchRadiusKm: 5 };
  async function request(path, account, body) {
    const res = await fetch(origin + path, {
      method: "POST", headers: account.headers, body: JSON.stringify(body), signal: AbortSignal.timeout(15_000),
    });
    return { status: res.status, body: await res.json() };
  }
  const quote = await request("/api/booking/quote", riders[0], route);
  assert.equal(quote.status, 200, JSON.stringify(quote.body));
  const made = await Promise.all(riders.map((rider) => request("/api/booking/create", rider, {
    ...route, expectedFare: quote.body.quote.breakdown.totalFare,
  })));
  assert.deepEqual(made.map((r) => r.status), [201, 201], JSON.stringify(made));
  const ids = made.map((r) => new mongoose.Types.ObjectId(r.body.booking._id));
  const offers = await bookings.find({ _id: { $in: ids } }).toArray();
  assert.equal(new Set(offers.map((offer) => String(offer.driver))).size, 2);
  assert.ok(offers.every((offer) => offer.matchingPolicyVersion === "h3-v1" && offer.status === "requested"));
  const first = offers.find((offer) => offer.driver.equals(drivers[0]._id));
  assert.ok(first);
  const other = offers.find((offer) => !offer._id.equals(first._id));
  const reject = await request(`/api/booking/${first._id}/reject`, drivers[0], {});
  assert.equal(reject.body.success, true, JSON.stringify(reject.body));
  const replacement = await bookings.findOne({ _id: first._id });
  assert.ok(replacement.driver.equals(drivers[2]._id));
  assert.notEqual(String(replacement.driver), String(other.driver));
  const fourth = await account("vendor", "Vehicle D", [92.525, 26.60]);
  const owner = riders.find((rider) => first.user.equals(rider._id));
  const rematch = await request(`/api/booking/${first._id}/rematch`, owner, {});
  assert.equal(rematch.status, 200, JSON.stringify(rematch.body));
  assert.equal(rematch.body.newDriverId, String(fourth._id));
  assert.equal(String((await bookings.findOne({ _id: first._id })).driver), String(fourth._id));
  console.log("Concurrent booking create reserved different drivers; decline and rider rematch moved the offer to different unreserved drivers.");
} finally { await db.close(); }
