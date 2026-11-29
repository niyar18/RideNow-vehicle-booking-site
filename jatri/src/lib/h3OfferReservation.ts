import type { ClientSession, Types } from "mongoose";
import connectDb from "@/lib/db";
import User from "@/models/user.model";
import Booking from "@/models/booking.model";
import { DISPATCH_FRESHNESS_MS, H3_DISPATCH_POLICY } from "@/lib/dispatchRanking";
import { DISPATCH_ATTEMPT_MS, DISPATCH_SEARCH_MS } from "@/lib/bookingStateMachine";

type Reservation<T> = { busy: true } | { busy: false; value: T };

/** Serialize final offer writes and acceptances on the same driver document. */
export async function withH3OfferReservation<T>(
  driver: Types.ObjectId,
  bookingId: Types.ObjectId | undefined,
  claim: (session: ClientSession) => Promise<T>,
): Promise<Reservation<T>> {
  const db = await connectDb();
  if (!db) throw new Error("Dispatch database unavailable.");
  return db.transaction(async (session) => {
    const now = Date.now();
    const recent = new Date(now - DISPATCH_FRESHNESS_MS);
    const lock = await User.updateOne({
      _id: driver, isOnline: true, vendorStatus: "approved", isVendorBlocked: { $ne: true },
      lastLocationUpdate: { $gte: recent },
      $and: [
        { $or: [{ lastHeartbeat: { $gte: recent } }, { lastHeartbeat: null }] },
        { $or: [{ dispatchBlockedUntil: { $lte: new Date(now) } }, { dispatchBlockedUntil: null }] },
      ],
    }, { $inc: { dispatchAcceptanceVersion: 1 } }, { session, timestamps: false });
    if (lock.matchedCount !== 1) return { busy: true } as const;
    const conflicting = await Booking.exists({
      driver, ...(bookingId ? { _id: { $ne: bookingId } } : {}),
      $or: [
        { matchingPolicyVersion: H3_DISPATCH_POLICY, status: { $in: ["requested", "searching_driver"] },
          dispatchAttemptStartedAt: { $gt: new Date(now - DISPATCH_ATTEMPT_MS) },
          dispatchSearchStartedAt: { $gt: new Date(now - DISPATCH_SEARCH_MS) } },
        { status: { $in: ["confirmed", "driver_assigned", "driver_arriving", "driver_arrived", "started", "ride_started", "ride_in_progress"] },
          updatedAt: { $gte: new Date(now - 3 * 60 * 60_000) } },
        { status: "awaiting_payment", updatedAt: { $gte: new Date(now - 10 * 60_000) } },
      ],
    }).session(session);
    if (conflicting) return { busy: true } as const;
    return { busy: false, value: await claim(session) } as const;
  });
}
