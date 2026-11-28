import { beforeEach, describe, expect, it, vi } from "vitest";
import { GET } from "@/app/api/booking/[id]/status/route";

const m = vi.hoisted(() => ({
  auth: vi.fn(), connect: vi.fn(), booking: vi.fn(), driver: vi.fn(), vehicle: vi.fn(),
}));
vi.mock("@/auth", () => ({ auth: m.auth }));
vi.mock("@/lib/db", () => ({ default: m.connect }));
vi.mock("@/models/booking.model", () => ({ default: { findById: m.booking } }));
vi.mock("@/models/user.model", () => ({ default: { findById: m.driver } }));
vi.mock("@/models/vehicle.model", () => ({ default: { findById: m.vehicle } }));

const fixture = () => GET(new Request("http://localhost/api/booking/test-trip/status"), {
  params: Promise.resolve({ id: "test-trip" }),
});

describe("tracking snapshot access", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    m.booking.mockReturnValue({ select: () => ({ lean: async () => ({
      status: "confirmed", user: "rider", driver: "partner", pickupOtp: "0012",
    }) }) });
    m.driver.mockReturnValue({ select: () => ({ lean: async () => ({
      _id: "partner", location: { coordinates: [91.73, 26.14] },
    }) }) });
  });

  it("requires a session before reading trip data", async () => {
    m.auth.mockResolvedValue(null);
    expect((await fixture()).status).toBe(401);
    expect(m.booking).not.toHaveBeenCalled();
  });

  it("denies a different account without loading driver data", async () => {
    m.auth.mockResolvedValue({ user: { id: "other", role: "user" } });
    expect((await fixture()).status).toBe(403);
    expect(m.driver).not.toHaveBeenCalled();
  });

  it("includes a rider's recovery location and ride code", async () => {
    m.auth.mockResolvedValue({ user: { id: "rider", role: "user" } });
    const res = await fixture();
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ driverLocation: [26.14, 91.73], pickupOtp: "0012" });
  });

  it("keeps the assigned driver's snapshot working without exposing rider codes", async () => {
    m.auth.mockResolvedValue({ user: { id: "partner", role: "vendor" } });
    const res = await fixture();
    expect(res.status).toBe(200);
    expect(await res.json()).not.toHaveProperty("pickupOtp");
  });
});
