import { Types } from "mongoose";
import { afterEach, describe, expect, it, vi } from "vitest";
import { escalateToNextCandidate, findEligibleCandidates } from "@/lib/driverMatchingEngine";
import { H3_DISPATCH_POLICY } from "@/lib/dispatchRanking";

const mock = vi.hoisted(() => ({ aggregate: vi.fn(), passenger: vi.fn(), vehicles: vi.fn(), busy: vi.fn(), wallets: vi.fn(), writes: vi.fn(), booking: vi.fn(), claim: vi.fn(), emit: vi.fn() }));
vi.mock("@/models/user.model", () => ({ default: {
  aggregate: mock.aggregate, findById: () => ({ select: () => ({ lean: mock.passenger }) }),
} }));
vi.mock("@/models/vehicle.model", () => ({ default: {
  find: mock.vehicles, create: mock.writes, updateOne: mock.writes,
} }));
vi.mock("@/models/booking.model", () => ({ default: { find: (query: object) => ({ distinct: () => mock.busy(query) }), findById: mock.booking, findOneAndUpdate: mock.claim } }));
vi.mock("@/models/wallet.model", () => ({ default: { find: (query: object) => ({ select: () => ({ lean: () => mock.wallets(query) }) }) } }));

vi.mock("@/lib/h3OfferReservation", () => ({
  withH3OfferReservation: async (_driver: unknown, _booking: unknown, claim: (session: unknown) => Promise<unknown>) =>
    ({ busy: false, value: await claim({ mockSession: 1 }) }),
}));
vi.mock("@/lib/socketServerEmit", () => ({ emitSocketEvent: mock.emit }));

const driver = (offset: number, fields: object = {}) => ({
  _id: new Types.ObjectId(), name: "Test driver",
  location: { coordinates: [91.74105, 26.1655 + offset] }, ...fields,
});
const eligibleWoman = () => ({ safetyMatching: { driverCategory: "woman", driverVerificationStatus: "verified" } });
const vehicle = (owner: Types.ObjectId, type = "auto") => ({ owner, type, _id: new Types.ObjectId() });
const defaults = { pickupLng: 91.74105, pickupLat: 26.1655, vehicleType: "auto" };

afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.clearAllMocks(); });

describe("H3 dispatch candidate policy", () => {
  it("uses an indexed, bounded query and filters owned fleet, dues, busy drivers and rider preferences without writes", async () => {
    vi.stubEnv("DISPATCH_H3_ENABLED", "true");
    vi.stubEnv("DISPATCH_OSRM_TABLE_BASE_URL", "");
    const wanted = driver(0.011, eligibleWoman());
    const busy = driver(0.004, eligibleWoman());
    const delinquent = driver(0.005, eligibleWoman());
    const noVehicle = driver(0.003, eligibleWoman());
    const wrongPreference = driver(0.006);
    const participant = new Types.ObjectId();
    const all = [wanted, busy, delinquent, noVehicle, wrongPreference];
    const actual = vehicle(wanted._id);
    mock.aggregate.mockResolvedValue(all);
    mock.passenger.mockResolvedValue({ safetyMatching: { womenOnlyEligible: true } });
    mock.busy.mockResolvedValue([busy._id]);
    mock.wallets.mockResolvedValue([{ userId: delinquent._id }]);
    mock.vehicles.mockReturnValue({ select: () => ({ sort: () => ({ lean: async () => [actual, ...[busy, delinquent, wrongPreference].map((v) => vehicle(v._id))] }) }) });
    const result = await findEligibleCandidates({ ...defaults, passengerId: participant, driverPreference: "woman" });
    expect(result).toMatchObject({ success: true, matchingPolicyVersion: H3_DISPATCH_POLICY, totalEligibleFound: 1 });
    expect(result.candidates.map((c) => c.vehicleId)).toEqual([actual._id]);
    const [geo, limit] = mock.aggregate.mock.calls[0][0];
    expect(geo.$geoNear).toMatchObject({
      key: "location", maxDistance: 25005, spherical: true,
      near: { type: "Point", coordinates: [defaults.pickupLng, defaults.pickupLat] },
      query: {
        _id: { $nin: [participant] }, isOnline: true, vendorStatus: "approved",
        isVendorBlocked: { $ne: true }, lastLocationUpdate: { $gte: expect.any(Date) },
      },
    });
    expect(limit).toEqual({ $limit: 500 });
    expect(mock.vehicles).toHaveBeenCalledWith(expect.objectContaining({
      owner: { $in: all.map((row) => row._id) }, status: "approved", isActive: true,
      type: { $in: expect.arrayContaining([/^auto$/i]) },
    }));
    expect(mock.writes).not.toHaveBeenCalled();
  });

  it("continues honoring in-flight H3 queues after flag rollback and limits fresh offers to three", async () => {
    vi.stubEnv("DISPATCH_H3_ENABLED", "false");
    vi.stubEnv("DISPATCH_OSRM_TABLE_BASE_URL", "https://test-osrm.example.test");
    const all = [driver(0.01), driver(0.02), driver(0.03), driver(0.04)];
    mock.aggregate.mockResolvedValue(all);
    mock.busy.mockResolvedValue([]);
    mock.wallets.mockResolvedValue([]);
    mock.vehicles.mockReturnValue({ select: () => ({ sort: () => ({ lean: async () => all.map((row) => vehicle(row._id)) }) }) });
    const routing = vi.fn().mockResolvedValue(Response.json({ code: "Ok", durations: [[500], [300], [400], [100]] }));
    vi.stubGlobal("fetch", routing);
    const result = await findEligibleCandidates({ ...defaults, matchingPolicyVersion: H3_DISPATCH_POLICY, maxCandidates: 10 });
    expect(result.candidates.map((row) => row.driverId)).toEqual([all[3]._id, all[1]._id, all[2]._id]);
    expect(routing).toHaveBeenCalledTimes(1);
  });

  it("commits the next qualified single offer after decline and skips a competing transition", async () => {
    const old = driver(0.02);
    const next = driver(0.01);
    const rider = new Types.ObjectId();
    const nextVehicle = vehicle(next._id);
    const original = {
      _id: new Types.ObjectId(), user: rider, driver: old._id, candidateDrivers: [old._id, next._id],
      status: "requested", matchingPolicyVersion: H3_DISPATCH_POLICY,
      pickupLocation: { coordinates: [defaults.pickupLng, defaults.pickupLat] },
      fareBreakdown: { vehicleType: "auto" }, updatedAt: new Date(), currentDriverIndex: 0,
      dispatchSearchStartedAt: new Date(Date.now() - 1_000), dispatchAttemptStartedAt: new Date(Date.now() - 1_000),
    };
    mock.booking.mockResolvedValue(original);
    mock.aggregate.mockResolvedValue([next]);
    mock.busy.mockResolvedValue([]);
    mock.wallets.mockResolvedValue([]);
    mock.vehicles.mockReturnValue({ select: () => ({ sort: () => ({ lean: async () => [nextVehicle] }) }) });
    mock.claim.mockResolvedValueOnce({ ...original, driver: next._id, vehicle: nextVehicle._id, pickupOtp: "fixture-only" });
    const actor = { role: "driver" as const, id: String(old._id) };
    expect(await escalateToNextCandidate(original._id, "rejected", actor)).toMatchObject({
      success: true, currentDriverIndex: 1, nextDriverId: next._id,
    });
    expect(mock.claim).toHaveBeenCalledWith(expect.objectContaining({
      _id: original._id, driver: old._id, status: "requested", updatedAt: original.updatedAt,
    }), expect.objectContaining({
      $set: expect.objectContaining({ driver: next._id, vehicle: nextVehicle._id }),
      $addToSet: { cancelledDriverIds: old._id },
    }), { new: true, session: { mockSession: 1 } });
    expect(mock.emit).toHaveBeenCalledTimes(1);
    expect(mock.emit.mock.calls[0][0]).toMatchObject({ userId: String(next._id), event: "new-booking" });
    expect(mock.emit.mock.calls[0][0].data).not.toHaveProperty("pickupOtp");

    mock.claim.mockResolvedValueOnce(null);
    mock.booking.mockResolvedValueOnce(original).mockResolvedValueOnce({ ...original, status: "cancelled" });
    expect(await escalateToNextCandidate(original._id, "rejected", actor)).toMatchObject({ success: false, status: "cancelled" });
    expect(mock.emit).toHaveBeenCalledTimes(1);
  });

});
