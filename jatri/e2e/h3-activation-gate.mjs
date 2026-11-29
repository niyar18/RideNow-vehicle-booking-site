// Real Next app + loopback replica set. All accounts, vehicles and bookings are fictional.
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { encode } from "next-auth/jwt";
import { io } from "socket.io-client";
const uri = process.env.H3_TEST_URI;
const origin = process.env.H3_TEST_ORIGIN;
const gateway = process.env.H3_TEST_GATEWAY;
assert.match(uri ?? "", /^mongodb:\/\/127\.0\.0\.1:\d+\/jaatri_h3_fixture_[a-z0-9]+\?replicaSet=jaatriFixture$/);
assert.match(origin ?? "", /^http:\/\/127\.0\.0\.1:\d+$/);
if (gateway) assert.match(gateway, /^http:\/\/127\.0\.0\.1:\d+$/);
const client = await new mongoose.mongo.MongoClient(uri).connect();
try {
  const db = client.db();
  assert.equal((await db.admin().command({ hello: 1 })).setName, "jaatriFixture");
  const bookings = db.collection("bookings"), users = db.collection("users"), vehicles = db.collection("vehicles");
  assert.equal(await bookings.countDocuments(), 0);
  let duplicatePairs = 0;
  const results = [];
  for (let i = 0; i < 20; i++) {
    const now = new Date();
    const oid = () => new mongoose.Types.ObjectId();
    const driver = oid(), vehicle = oid(), rideA = oid(), rideB = oid(), riderA = oid(), riderB = oid();
    const email = `${driver}@fixture.invalid`;
    await users.insertMany([
      { _id: driver, name: "Fixture Driver", email, role: "vendor", vendorStatus: "approved", isOnline: true, mobileNumber: "9999911111", lastLocationUpdate: now, lastHeartbeat: now, location: { type: "Point", coordinates: [91.738, 26.15] } },
      { _id: riderA, name: "Fixture Rider One", email: `${riderA}@fixture.invalid`, role: "user" },
      { _id: riderB, name: "Fixture Rider Two", email: `${riderB}@fixture.invalid`, role: "user" },
    ]);
    await vehicles.insertOne({ _id: vehicle, owner: driver, type: "car", vehicleModel: "Fixture Car", number: `FIXTURE-${i}`, status: "approved", isActive: true });
    const offer = {
      driver, vehicle, status: "requested", paymentStatus: "pending", fare: 100, matchingPolicyVersion: "h3-v1",
      candidateDrivers: [driver], currentDriverIndex: 0, dispatchSearchStartedAt: now, dispatchAttemptStartedAt: now,
      createdAt: now, updatedAt: now, pickupAddress: "Fixture Market", dropAddress: "Fixture Station",
      pickupLocation: { type: "Point", coordinates: [91.73, 26.15] },
      dropLocation: { type: "Point", coordinates: [91.74, 26.16] }, userMobileNumber: "9999912222",
    };
    const competingPolicy = i < 10 ? "h3-v1" : "v1";
    await bookings.insertMany([{ ...offer, _id: rideA, user: riderA },
      { ...offer, _id: rideB, user: riderB, matchingPolicyVersion: competingPolicy }]);
    const salt = "authjs.session-token";
    const token = await encode({ salt, secret: "local-h3-fixture-only",
      token: { email, id: String(driver), role: "vendor", name: "Fixture Driver", lastRoleCheck: Date.now() } });
    const accept = async (id) => {
      const res = await fetch(`${origin}/api/booking/${id}/accept`, {
        method: "POST", headers: { cookie: `${salt}=${token}` }, signal: AbortSignal.timeout(10_000),
      });
      return { status: res.status, body: await res.json() };
    };
    const headers = { cookie: `${salt}=${token}` };
    const pending = async () => {
      const res = await fetch(`${origin}/api/partner/bookings/pending`, { headers });
      assert.equal(res.status, 200);
      return (await res.json()).bookings;
    };
    if (i === 0) {
      const lateSearch = new Date(Date.now() - 85_000);
      await bookings.updateOne({ _id: rideA }, { $set: { dispatchSearchStartedAt: lateSearch } });
      const seen = (await pending()).find((row) => row._id === String(rideA));
      assert.equal(seen.offerExpiresAt, lateSearch.getTime() + 90_000);
      assert.equal(Object.hasOwn(seen, "matchingPolicyVersion"), false);
      if (gateway) {
        const tokenResponse = await fetch(`${origin}/api/socket/token`, { headers });
        assert.equal(tokenResponse.status, 200);
        const { token: gatewayToken } = await tokenResponse.json();
        const socket = io(gateway, { autoConnect: false, auth: { token: gatewayToken }, transports: ["websocket"], reconnection: false });
        try {
          await new Promise((resolve, reject) => {
            socket.once("connect", resolve);
            socket.once("connect_error", reject);
            socket.connect();
          });
          const arrived = new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error("Gateway did not deliver the offer.")), 5000);
            socket.once("new-booking", (data) => { clearTimeout(timer); resolve(data); });
          });
          const emitting = fetch(`${gateway}/emit`, { method: "POST", headers: {
            "Content-Type": "application/json", "x-socket-secret": "local-h3-fixture-only",
          }, body: JSON.stringify({ userId: String(driver), event: "new-booking", data: {
            bookingId: String(rideA), fare: 100, offerExpiresAt: seen.offerExpiresAt, pickupOtp: "fixture-only",
          } }) });
          const [emit, offerEvent] = await Promise.all([emitting, arrived]);
          assert.equal(emit.status, 200);
          assert.equal(offerEvent.offerExpiresAt, seen.offerExpiresAt);
          assert.equal(Object.hasOwn(offerEvent, "pickupOtp"), false);
          console.log("Socket gateway preserved the app's absolute expiry.");
        } finally { socket.disconnect(); }
      }
      // Recheck immediately once the persisted server deadline is in the past.
      await bookings.updateOne({ _id: rideA }, { $set: { dispatchSearchStartedAt: new Date(Date.now() - 91_000) } });
      assert.equal((await pending()).some((row) => row._id === String(rideA)), false);
      assert.ok([403, 409].includes((await accept(rideA)).status));
      await bookings.updateOne({ _id: rideA }, { $set: { dispatchSearchStartedAt: now } });
      console.log("Pending API and acceptance enforce the same server expiry.");
    }
    const responses = await Promise.all([accept(rideA), accept(rideB)]);
    assert.ok(responses.some((reply) => reply.status === 200), JSON.stringify(responses.map((r) => ({ status: r.status, message: r.body.message }))));
    const persisted = await bookings.countDocuments({ _id: { $in: [rideA, rideB] }, status: "awaiting_payment", driver });
    if (persisted === 2) duplicatePairs++;
    if (persisted === 1) assert.equal(responses.find(r => r.status === 409)?.body.errorCode, "DRIVER_BUSY");
    const winner = responses[0].status === 200 ? rideA : rideB;
    const retry = await accept(winner);
    assert.equal(retry.status, 200);
    assert.equal(retry.body.isDuplicate, true);
    results.push({ competingPolicy, http: responses.map(r => r.status), persisted });
  }
  console.log(JSON.stringify({ duplicatePairs, tests: results.length, results }));
  assert.equal(duplicatePairs, 0, "Activation gate: each driver may commit to only one ride.");
} finally {
  await client.close();
}
