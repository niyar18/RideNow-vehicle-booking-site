// Local-only fixture. Optional dashboard path must render VendorDashboard with a synthetic approved driver.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { encode } from "next-auth/jwt";
const deps = createRequire(resolve(process.env.AUDIT_DEPS || "/tmp/jaatri-cookie-test-tools", "package.json"));
const { chromium } = deps("playwright-core");
const origin = "http://127.0.0.1:" + (process.env.AUDIT_PORT || "3998");
const browser = await chromium.launch({ executablePath: process.env.AUDIT_CHROMIUM || "/usr/bin/chromium", args: ["--no-sandbox", "--no-proxy-server"] });
const pages = [
  ["/partner/pending-requests", /Incoming ride offer/i, /^5s$/],
  ...(process.env.AUDIT_DASHBOARD_PATH ? [[process.env.AUDIT_DASHBOARD_PATH, /Incoming Request/i, /^5s left$/]] : []),
];
try {
  for (const [path, title, timer] of pages) {
    const context = await browser.newContext({ viewport: { width: 360, height: 820 }, reducedMotion: "reduce", serviceWorkers: "block" });
    const user = { _id: "507f191e810c19729de860ea", id: "507f191e810c19729de860ea", name: "Test driver", role: "vendor", isMobileVerified: true, mobileNumber: "9999911111", lastRoleCheck: Date.now() };
    const salt = "authjs.session-token";
    await context.addCookies([{ name: salt, url: origin, value: await encode({ salt, secret: "local-fixture-only", token: user }) }]);
    await context.addInitScript(() => localStorage.setItem("ridenow_cookie_consent_v1", "{}"));
    await context.routeWebSocket(/.*/, ws => ws.close());
    let actions = 0;
    const now = Date.now();
    const offer = { _id: "507f191e810c19729de860eb", createdAt: new Date(now - 85_000).toISOString(), offerExpiresAt: now + 5_000, pickupAddress: "Fixture market", dropAddress: "Fixture station", fare: 280 };
    await context.route("**/*", route => {
      const url = new URL(route.request().url());
      if (url.origin !== origin) return route.abort();
      if (!url.pathname.startsWith("/api/")) return route.continue();
      if (route.request().method() !== "GET") actions++;
      if (url.pathname === "/api/auth/session") return route.fulfill({ json: { user } });
      if (url.pathname === "/api/me") return route.fulfill({ json: user });
      if (url.pathname === "/api/partner/bookings/pending") return route.fulfill({ json: { bookings: [offer] } });
      return route.fulfill({ json: { success: true } });
    });
    const page = await context.newPage();
    await page.clock.install({ time: new Date(now - 100) });
    await page.clock.pauseAt(new Date(now));
    await page.goto(origin + path);
    const dialog = page.getByRole("dialog", { name: title });
    await dialog.getByText(timer).waitFor();
    await page.clock.fastForward(5_100);
    await dialog.getByRole("status").filter({ hasText: "This offer has expired." }).waitFor();
    assert.equal(await dialog.getByRole("button", { name: /accept/i }).isDisabled(), true);
    assert.equal(actions, 0);
    await dialog.getByRole("button", { name: "Dismiss expired offer" }).click();
    await dialog.waitFor({ state: "hidden" });
    await context.close();
    console.log(path + ": five-second late offer, expiry, disabled accept and no competing mutation passed.");
  }
} finally { await browser.close(); }
