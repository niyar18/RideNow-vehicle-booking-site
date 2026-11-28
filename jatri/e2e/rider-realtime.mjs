// Loopback-only fixture. Tests the rider page with a real Socket.IO WebSocket
// and mocked booking, token, and recovery responses; never uses real rides.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { encode } from "next-auth/jwt";

const deps = createRequire(resolve(process.env.AUDIT_DEPS || "/tmp/jaatri-realtime", "package.json"));
const { chromium } = deps("playwright-core");
const { Server } = deps("socket.io");
const origin = "http://127.0.0.1:" + (process.env.AUDIT_PORT || "3920");
const socketPort = 3921;
const socketUrl = "ws://127.0.0.1:" + socketPort;
const tripId = "507f191e810c19729de860ea";
const path = "/api/booking/" + tripId;
const fixtureToken = "fixture-token";
const room = "booking-" + tripId;
const rider = { id: "fixture-rider", _id: "fixture-rider", role: "user", isMobileVerified: true, email: "rider@example.invalid" };
const driver = { _id: "fixture-driver", name: "Fixture driver" };
const ride = { _id: tripId, user: rider, driver, status: "confirmed", paymentStatus: "cash", fare: 250,
  pickupAddress: "Fixture pickup", dropAddress: "Fixture dropoff",
  pickupLocation: { coordinates: [91.73, 26.15] }, dropLocation: { coordinates: [91.74, 26.16] },
};
const server = createServer();
const io = new Server(server, { transports: ["websocket"] });

let allowed = false;
let denied = 0;
let joined = 0;
let transport;
io.on("connection", (socket) => {
  transport = socket.conn.transport.name;
  socket.on("authenticate", (_, ack) => { if (typeof ack === "function") ack({ success: true }); });
  socket.on("join-booking", (payload, ack) => {
    if (typeof ack !== "function") return;
    if (!allowed || payload.bookingId !== tripId || payload.token !== fixtureToken) {
      denied++;
      ack({ success: false });
      return;
    }
    socket.join(room);
    joined++;
    ack({ success: true, room, isObserver: false });
  });
  socket.on("leave-booking", (id) => socket.leave("booking-" + id));
});
await new Promise((done) => server.listen(socketPort, "127.0.0.1", done));
let browser;
try {
  browser = await chromium.launch({
    executablePath: process.env.AUDIT_CHROMIUM,
    args: ["--no-sandbox", "--no-proxy-server", "--disable-gpu"],
  });
  const context = await browser.newContext({ viewport: { width: 390, height: 780 }, serviceWorkers: "block" });
  await context.routeWebSocket((url) => url.protocol === "ws:" || url.protocol === "wss:", (ws) => {
    if (new URL(ws.url()).origin === socketUrl) ws.connectToServer();
    else ws.close();
  });
  const salt = "authjs.session-token";
  await context.addCookies([{ name: salt, url: origin, value: await encode({
    salt, secret: "local-fixture-only", token: { ...rider, lastRoleCheck: Date.now() },
  }) }]);
  await context.addInitScript(() => localStorage.setItem("ridenow_cookie_consent_v1", "{}"));

  let polls = 0;
  let initial = 0;
  let snapshotStatus = "confirmed";
  let gpsRouteSeen = false;
  await context.route("**/*", async (route) => {
    const url = new URL(route.request().url());
    if (url.hostname === "router.project-osrm.org" && url.pathname.includes("91.735,26.155;")) {
      gpsRouteSeen = true;
      return route.fulfill({ json: { routes: [{ geometry: { coordinates: [[91.735, 26.155], [91.74, 26.16]] } }] } });
    }
    if (url.origin !== origin) return route.abort();
    if (!url.pathname.startsWith("/api/")) return route.continue();
    let json = {};
    if (url.pathname === path) { initial++; json = ride; }
    if (url.pathname === path + "/status") { polls++; json = { status: snapshotStatus, driver }; }
    if (url.pathname === "/api/socket/token") json = { success: true, token: fixtureToken, userId: rider.id };
    if (url.pathname === "/api/auth/session") json = { user: rider };
    return route.fulfill({ json });
  });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.clock.install();
  const until = async (condition, label) => {
    for (let i = 0; i < 120; i++) {
      if (await condition()) return;
      await new Promise((done) => setTimeout(done, 50));
    }
    assert.fail(label);
  };

  await page.goto(origin + "/ride/" + tripId);
  await until(() => denied > 0, "client never attempted a verified room join");
  assert.equal(initial, 1);
  await page.clock.fastForward(6_500);
  await until(() => polls > 0, "a connected but unacknowledged socket did not use HTTP");

  // Recover room membership over an actual WebSocket, even though the first
  // transport had already connected. Allow server-side authorization now.
  allowed = true;
  for (const socket of io.sockets.sockets.values()) socket.conn.close();
  await page.clock.runFor(3_800);
  await until(() => joined > 0, "client did not rejoin after disconnect");
  assert.equal(transport, "websocket");
  await until(() => polls >= 2, "expected a reconnect snapshot");
  const healthyBaseline = polls;
  snapshotStatus = "started";
  io.to(room).emit("booking-updated", { bookingId: tripId, status: "started" });
  await until(() => page.getByText("On the Way", { exact: true }).first().count(), "pushed status did not reach the rider");
  io.to(room).emit("driver-location", { bookingId: tripId, latitude: 26.155, longitude: 91.735 });
  await until(() => gpsRouteSeen, "pushed location did not reach the rider map logic");
  await page.clock.fastForward(18_000);
  await page.evaluate(() => Promise.resolve());
  assert.equal(polls, healthyBaseline, "healthy socket still polls every few seconds");

  // A missed push is reconciled by the slow safety snapshot. Next, a terminal
  // push must leave the room and stop subsequent polling altogether.
  snapshotStatus = "auto_rematching";
  await page.clock.fastForward(18_000);
  await until(() => polls > healthyBaseline, "slow safety snapshot did not run");
  await until(() => page.getByText("Auto Re-matching", { exact: true }).first().count(), "snapshot did not repair the missed update");
  io.to(room).emit("booking-updated", { bookingId: tripId, status: "cancelled" });
  await until(() => !(io.sockets.adapter.rooms.get(room)?.size), "ended ride retained room membership");
  const finishedBaseline = polls;
  await page.clock.fastForward(75_000);
  assert.equal(polls, finishedBaseline, "ended ride continued polling");
  assert.deepEqual(errors, []);
  console.log("Actual WebSocket push, denied join fallback, reconnect recovery, quiet healthy interval, missed-event repair and terminal cleanup passed.");
} finally {
  await browser?.close();
  await new Promise((done) => io.close(done));
}
