import { driverOfferExpired, driverOfferSecondsRemaining } from "@/lib/driverOfferTiming";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Types } from "mongoose";
import type { IBooking } from "@/models/booking.model";
import type { NextRequest } from "next/server";
import { rematchBooking } from "@/lib/bookingRematch";
import { currentH3Offer, h3OfferExpiresAt, transitionBookingState } from "@/lib/bookingStateMachine";
import { POST as cancelRide } from "@/app/api/booking/[id]/cancel/route";

const f = vi.hoisted(() => ({
  findById: vi.fn(), claim: vi.fn(), update: vi.fn(), release: vi.fn(), match: vi.fn(), emit: vi.fn(),
  userByEmail: vi.fn(), settleRiderCancellation: vi.fn(), push: vi.fn(),
  userById: vi.fn(), walletByUser: vi.fn(), ledger: vi.fn(), transaction: vi.fn(),
}));
vi.mock("@/auth", () => ({ auth: async () => ({ user: { email: "rider@example.test" } }) }));
vi.mock("@/lib/db", () => ({ default: async () => ({ transaction: f.transaction }) }));
vi.mock("@/models/booking.model", () => ({
  default: { findById: f.findById, findOneAndUpdate: f.claim, updateOne: f.update },
}));
vi.mock("@/models/user.model", () => ({ default: { findOne: f.userByEmail, findById: f.userById } }));
vi.mock("@/models/wallet.model", () => ({ default: { findOne: f.walletByUser } }));
vi.mock("@/models/wallet-transaction.model", () => ({ default: { create: f.ledger } }));
vi.mock("@/lib/walletLedger", () => ({ generateTransactionId: () => "TEST-REFUND" }));
vi.mock("@/lib/studentDiscountEngine", () => ({ releaseStudentDiscountReservation: f.release }));
vi.mock("@/lib/referralEngine", () => ({}));
vi.mock("@/lib/driverMatchingEngine", () => ({ findEligibleCandidates: f.match }));
vi.mock("@/lib/socketServerEmit", () => ({ emitSocketEvent: f.emit }));
vi.mock("@/lib/webPush", () => ({ sendPushToUser: f.push }));
vi.mock("@/lib/cancellationEngine", () => ({
  calculateDynamicCancellationFee: () => ({ fee: 0, feeApplied: false }),
  processRideCancellationSettlement: f.settleRiderCancellation,
}));

const rider = new Types.ObjectId();
const originalDriver = new Types.ObjectId();
const replacementDriver = new Types.ObjectId();
const replacementVehicle = new Types.ObjectId();
const bookingId = new Types.ObjectId();
const booking = (patch: Partial<IBooking> = {}) => ({
  _id: bookingId, user: rider, driver: originalDriver, status: "confirmed", pickupLocation: { coordinates: [92, 26] },
  paymentStatus: "cash", currentDriverIndex: 1, updatedAt: new Date("2026-10-05T01:00:00Z"), ...patch,
}) as IBooking;
const candidate = {
  driverId: replacementDriver, vehicleId: replacementVehicle, driverName: "Replacement",
  driverMobile: "", distanceKm: 2,
};

beforeEach(() => {
  vi.resetAllMocks();
  f.match.mockResolvedValue({ candidates: [candidate] });
  f.emit.mockResolvedValue(true);
  f.userByEmail.mockReturnValue({ select: () => ({ lean: async () => ({ _id: rider, role: "user" }) }) });
  f.settleRiderCancellation.mockResolvedValue({ refundAmount: 0 });
});

describe("booking dispatch stability", () => {
  it("does not accept a queued H3 driver or a stale one-driver offer", async () => {
    const now = Date.now();
    const offered = booking({
      status: "requested", matchingPolicyVersion: "h3-v1",
      candidateDrivers: [originalDriver, replacementDriver],
      dispatchSearchStartedAt: new Date(now - 1_000), dispatchAttemptStartedAt: new Date(now - 1_000),
    });
    f.findById.mockResolvedValue(offered);
    const params = { bookingId, actorRole: "driver" as const, targetStatus: "confirmed" as const, expectedOffer: offered };
    expect(await transitionBookingState({ ...params, actorId: replacementDriver, payload: { driver: replacementDriver }}))
      .toMatchObject({ success: false, errorCode: "UNAUTHORIZED" });
    const expired = { ...offered, dispatchAttemptStartedAt: new Date(now - 46_000) } as IBooking;
    f.findById.mockResolvedValue(expired);
    expect(await transitionBookingState({ ...params, expectedOffer: expired, actorId: originalDriver, payload: { driver: originalDriver }}))
      .toMatchObject({ success: false, errorCode: "UNAUTHORIZED" });
    expect(f.claim).not.toHaveBeenCalled();
  });

  it("does not accept an H3 offer after another transition wins the exact-offer CAS", async () => {
    const offered = booking({
      status: "requested", matchingPolicyVersion: "h3-v1",
      candidateDrivers: [originalDriver, replacementDriver],
      dispatchSearchStartedAt: new Date(), dispatchAttemptStartedAt: new Date(),
    });
    f.findById.mockResolvedValueOnce(offered).mockResolvedValueOnce(booking({ status: "cancelled" }));
    f.claim.mockResolvedValue(null);
    expect(await transitionBookingState({
      bookingId, actorId: originalDriver, actorRole: "driver", targetStatus: "confirmed",
      expectedOffer: offered, payload: { driver: originalDriver },
    })).toMatchObject({ success: false, currentStatus: "cancelled", errorCode: "RACE_CONDITION" });
    expect(f.claim).toHaveBeenCalledWith(expect.objectContaining({
      _id: bookingId, driver: originalDriver, status: "requested", currentDriverIndex: 1, updatedAt: offered.updatedAt,
    }), expect.anything(), { new: true });
    expect(f.emit).not.toHaveBeenCalled();
  });

  it("commits the replacement and never publishes a false terminal update", async () => {
    const observed = booking();
    f.claim.mockResolvedValue(booking({ status: "requested", driver: replacementDriver }));
    await rematchBooking(observed, { role: "driver", id: String(originalDriver) });

    expect(f.match).toHaveBeenCalledWith(expect.objectContaining({ excludeDriverIds: [String(originalDriver)] }));
    expect(f.claim).toHaveBeenCalledWith(
      expect.objectContaining({ _id: bookingId, driver: String(originalDriver), status: "confirmed", updatedAt: observed.updatedAt }),
      expect.objectContaining({ $set: expect.objectContaining({
        status: "requested", driver: replacementDriver, candidateDrivers: [replacementDriver], currentDriverIndex: 0,
      }) }),
      { new: true },
    );
    expect(f.emit).toHaveBeenCalledTimes(2);
    expect(f.emit).toHaveBeenLastCalledWith(expect.objectContaining({
      event: "auto-rematch-success", directBookingId: String(bookingId),
      data: expect.objectContaining({ status: "requested" }),
    }));
    expect(f.emit.mock.calls.every(([event]) => event.data?.status !== "cancelled")).toBe(true);
  });

  it("sends nothing when a concurrent cancellation wins the rematch compare-and-swap", async () => {
    f.claim.mockResolvedValue(null);
    expect(await rematchBooking(booking(), { role: "driver", id: String(originalDriver) })).toBeNull();
    expect(f.emit).not.toHaveBeenCalled();
  });

  it("doesn't reopen any terminal or underway trip", async () => {
    for (const status of ["cancelled", "expired", "no_drivers_available", "started", "completed"] as const) {
      expect(await rematchBooking(booking({ status }), { role: "user", id: String(rider) })).toBeNull();
    }
    expect(f.claim).not.toHaveBeenCalled();
    expect(f.emit).not.toHaveBeenCalled();
  });

  it("closes an exhausted non-prepaid search with a real, committed no-driver status", async () => {
    f.match.mockResolvedValue({ candidates: [] });
    f.claim.mockResolvedValue(booking({ status: "no_drivers_available" }));
    await rematchBooking(booking(), { role: "driver", id: String(originalDriver) });
    expect(f.claim).toHaveBeenCalledWith(
      expect.anything(), expect.objectContaining({ $set: expect.objectContaining({
        status: "no_drivers_available", driver: null, candidateDrivers: [],
      }) }), expect.anything(),
    );
    expect(f.release).toHaveBeenCalledTimes(1);
    expect(f.emit).toHaveBeenCalledTimes(1);
    expect(f.emit).toHaveBeenLastCalledWith(expect.objectContaining({
      event: "booking-updated", data: { bookingId: String(bookingId), status: "no_drivers_available" },
    }));
  });

  it("doesn't expire or accept from an old attempt snapshot after the driver changes", async () => {
    const oldOffer = booking({ status: "requested" });
    f.findById.mockResolvedValue(booking({ status: "requested", driver: replacementDriver }));
    for (const targetStatus of ["expired", "confirmed"] as const) {
      const result = await transitionBookingState({
        bookingId, targetStatus, expectedOffer: oldOffer, actorRole: "system",
      });
      expect(result).toMatchObject({ success: false, errorCode: "RACE_CONDITION" });
    }
    expect(f.claim).not.toHaveBeenCalled();
  });

  it("reports the actual committed winner after a transition loses the atomic write", async () => {
    const offer = booking({ status: "requested" });
    f.findById.mockResolvedValueOnce(offer).mockResolvedValueOnce(booking({ status: "confirmed" }));
    f.claim.mockResolvedValue(null);
    const result = await transitionBookingState({
      bookingId, targetStatus: "expired", expectedOffer: offer, actorRole: "system",
    });
    expect(result).toMatchObject({ success: false, currentStatus: "confirmed", errorCode: "RACE_CONDITION" });
    expect(f.release).not.toHaveBeenCalled();
  });

  it("allows another eligible driver to accept a cash offer, but only from its validated snapshot", async () => {
    const offer = booking({ status: "requested", candidateDrivers: [originalDriver, replacementDriver] });
    f.findById.mockResolvedValue(offer);
    f.claim.mockResolvedValue(booking({ status: "confirmed", driver: replacementDriver }));
    const result = await transitionBookingState({
      bookingId, targetStatus: "confirmed", expectedOffer: offer,
      actorRole: "driver", actorId: replacementDriver, payload: { driver: replacementDriver },
    });
    expect(result).toMatchObject({ success: true, currentStatus: "confirmed" });
    expect(f.claim).toHaveBeenCalledWith(
      expect.objectContaining({ status: "requested", driver: originalDriver }),
      expect.objectContaining({ $set: expect.objectContaining({ status: "confirmed", driver: replacementDriver }) }),
      expect.anything(),
    );
  });

  it("commits paid no-driver status and the existing wallet refund in the same transaction", async () => {
    const observed = booking({ paymentStatus: "paid", fare: 90 });
    const session = { marker: "local test session" };
    const committed = { ...observed, status: "no_drivers_available", save: vi.fn() };
    const wallet = { _id: new Types.ObjectId(), balance: 10, save: vi.fn() };
    const customer = { walletBalance: 10, save: vi.fn() };
    f.match.mockResolvedValue({ candidates: [] });
    f.transaction.mockImplementation(async (callback) => callback(session));
    f.claim.mockResolvedValue(committed);
    f.userById.mockReturnValue({ session: () => ({ select: async () => customer }) });
    f.walletByUser.mockReturnValue({ session: async () => wallet });

    await rematchBooking(observed, { role: "driver", id: String(originalDriver) });
    expect(f.claim).toHaveBeenCalledWith(expect.anything(), expect.anything(), { new: true, session });
    expect(f.ledger).toHaveBeenCalledWith(
      [expect.objectContaining({ amount: 90, category: "ride_refund", balanceBefore: 10, balanceAfter: 100 })],
      { session },
    );
    expect(committed.paymentStatus).toBe("refunded");
    expect(committed.save).toHaveBeenCalledWith({ session });
    expect(f.ledger.mock.invocationCallOrder[0]).toBeLessThan(f.emit.mock.invocationCallOrder[0]);
  });

  it("does not emit terminal status if the paid refund transaction fails", async () => {
    f.match.mockResolvedValue({ candidates: [] });
    f.transaction.mockRejectedValue(new Error("wallet transaction unavailable"));
    await expect(rematchBooking(booking({ paymentStatus: "paid", fare: 90 }), {
      role: "driver", id: String(originalDriver),
    })).rejects.toThrow("wallet transaction unavailable");
    expect(f.emit).not.toHaveBeenCalled();
  });

  it("does not notify or claim a rider cancellation that lost the state transition", async () => {
    const offer = booking({ status: "requested", driver: undefined });
    f.findById.mockResolvedValueOnce(offer).mockResolvedValueOnce(offer)
      .mockResolvedValueOnce(booking({ status: "no_drivers_available" }));
    f.claim.mockResolvedValue(null);
    const response = await cancelRide(
      new Request("http://localhost/cancel", { method: "POST" }) as NextRequest,
      { params: Promise.resolve({ id: String(bookingId) }) },
    );
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ success: false });
    expect(f.emit).not.toHaveBeenCalled();
    expect(f.push).not.toHaveBeenCalled();
    expect(f.settleRiderCancellation).not.toHaveBeenCalled();
  });

  it("claims legitimate rider cancellation before any fee/refund and never claims an unconfirmed refund", async () => {
    const offer = booking({ status: "requested", driver: undefined, paymentStatus: "paid", fare: 90 });
    f.findById.mockResolvedValue(offer);
    f.claim.mockResolvedValue(booking({ ...offer, status: "cancelled" }));
    f.settleRiderCancellation.mockResolvedValue({ refundAmount: 90 });
    const response = await cancelRide(
      new Request("http://localhost/cancel", { method: "POST" }) as NextRequest,
      { params: Promise.resolve({ id: String(bookingId) }) },
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ success: true, settlementConfirmed: true, refundAmount: 90 });
    expect(f.claim.mock.invocationCallOrder[0]).toBeLessThan(f.settleRiderCancellation.mock.invocationCallOrder[0]);
    expect(f.update).toHaveBeenCalledWith(
      expect.objectContaining({ status: "cancelled" }),
      expect.objectContaining({ $set: expect.objectContaining({ paymentStatus: "refunded" }) }),
    );
  });
});


it("gives both driver screens the same five seconds as the server on a late H3 offer", () => {
  const epoch = 1_800_000_000_000;
  const driver = new Types.ObjectId("507f191e810c19729de860ea");
  const offer = { driver, createdAt: new Date(epoch), dispatchSearchStartedAt: new Date(epoch), dispatchAttemptStartedAt: new Date(epoch + 85_000) };
  const expiry = h3OfferExpiresAt(offer);
  expect(expiry).toBe(epoch + 90_000);
  expect(driverOfferSecondsRemaining(expiry, epoch + 85_000)).toBe(5);
  expect(currentH3Offer(offer, String(driver), expiry - 1)).toBe(true);
  expect(currentH3Offer(offer, String(driver), expiry)).toBe(false);
  expect(driverOfferExpired({ offerExpiresAt: expiry }, expiry)).toBe(true);
  expect(driverOfferExpired({}, expiry)).toBe(false);
});
