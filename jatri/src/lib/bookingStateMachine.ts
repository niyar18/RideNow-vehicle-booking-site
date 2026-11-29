import { H3_DISPATCH_POLICY } from "@/lib/dispatchRanking";
﻿/**
 * RideNow Booking State Machine (Phase 4 Core Architecture)
 * Enforces canonical state transitions, role-based authorization, idempotent state checks,
 * and atomic concurrency locks against race conditions.
 */
import type { ClientSession, Types } from "mongoose";
import Booking, { BookingStatus, IBooking } from "@/models/booking.model";
import { finalizeStudentDiscountUsage, releaseStudentDiscountReservation } from "@/lib/studentDiscountEngine";
import { processReferralRewardOnRideCompletion } from "@/lib/referralEngine";

export type AllowedTransitionRole = "user" | "driver" | "admin" | "system";

export const SEARCHING_BOOKING_STATUSES: BookingStatus[] = ["requested", "searching_driver", "auto_rematching"];
export const ASSIGNED_BOOKING_STATUSES: BookingStatus[] = [
  "awaiting_payment", "confirmed", "driver_assigned", "driver_arriving", "driver_arrived",
];
export const ACTIVE_BOOKING_STATUSES: BookingStatus[] = [
  ...SEARCHING_BOOKING_STATUSES, ...ASSIGNED_BOOKING_STATUSES,
  "started", "ride_started", "ride_in_progress",
];
export const DISPATCH_SEARCH_MS = 90_000;
export const DISPATCH_ATTEMPT_MS = 45_000;
export const STALE_SEARCH_MS = 120_000;

type DispatchSnapshot = Pick<IBooking, "status" | "driver" | "currentDriverIndex" | "updatedAt">;

/** Filter the exact offer observed before asynchronous work. Older records may lack the index. */
export function dispatchSnapshotFilter(booking: DispatchSnapshot) {
  return {
    status: booking.status,
    driver: booking.driver ?? null,
    currentDriverIndex: booking.currentDriverIndex || { $in: [0, null] },
    ...(booking.updatedAt ? { updatedAt: booking.updatedAt } : {}),
  };
}

export function dispatchSearchStartedAt(booking: Pick<IBooking, "dispatchSearchStartedAt" | "createdAt">) {
  return new Date(booking.dispatchSearchStartedAt || booking.createdAt || Date.now()).getTime();
}

type OfferTimes = Pick<IBooking, "createdAt" | "dispatchSearchStartedAt" | "dispatchAttemptStartedAt">;

export function h3OfferExpiresAt(booking: OfferTimes) {
  const search = new Date(booking.dispatchSearchStartedAt || booking.createdAt).getTime();
  const attempt = booking.dispatchAttemptStartedAt ? new Date(booking.dispatchAttemptStartedAt).getTime() : NaN;
  return Number.isFinite(search) && Number.isFinite(attempt)
    ? Math.min(search + DISPATCH_SEARCH_MS, attempt + DISPATCH_ATTEMPT_MS)
    : 0;
}

export function currentH3Offer(booking: OfferTimes & Pick<IBooking, "driver">, actorId: string, now = Date.now()) {
  const attempt = booking.dispatchAttemptStartedAt ? new Date(booking.dispatchAttemptStartedAt).getTime() : NaN;
  return booking.driver?.toString() === actorId && attempt <= now && now < h3OfferExpiresAt(booking);
}

export function canRematchBooking(status: BookingStatus, actor: "user" | "driver") {
  return ASSIGNED_BOOKING_STATUSES.includes(status) ||
    (actor === "user" && SEARCHING_BOOKING_STATUSES.includes(status));
}

async function commitUnfulfilledBooking<T extends IBooking>(
  booking: IBooking,
  claim: (session?: ClientSession) => Promise<T | null>,
) {
  if (booking.paymentStatus !== "paid") return claim();
  const [{ default: connectDb }, { settleUnfulfilledBooking }] = await Promise.all([
    import("@/lib/db"),
    import("@/lib/unfulfilledBookingRefund"),
  ]);
  const connection = await connectDb();
  if (!connection) throw new Error("Database unavailable while settling the unfulfilled ride.");
  return settleUnfulfilledBooking(connection, claim);
}

/** Replacing a driver is not ride cancellation. Commit only the observed pre-pickup state. */
export async function commitBookingRematch(
  booking: IBooking,
  actor: { role: "user" | "driver"; id: string; reason?: string },
  candidates: { driverId: Types.ObjectId; driverMobile: string; vehicleId: Types.ObjectId }[],
  excludedDriverIds: string[],
) {
  if (!canRematchBooking(booking.status, actor.role)) return null;
  const replacement = candidates[0];
  const claim = (queue: typeof candidates) => async (session?: ClientSession) => {
    const replacement = queue[0];
    const now = new Date();
    return Booking.findOneAndUpdate(
    {
      _id: booking._id,
      ...dispatchSnapshotFilter(booking),
      paymentStatus: booking.paymentStatus,
      ...(actor.role === "user" ? { user: actor.id } : { driver: actor.id }),
    },
    {
      $set: {
        status: replacement ? "requested" : "no_drivers_available",
        driver: replacement?.driverId ?? null,
        driverMobileNumber: replacement?.driverMobile || "",
        ...(replacement ? { vehicle: replacement.vehicleId } : {}),
        candidateDrivers: queue.map((candidate) => candidate.driverId),
        currentDriverIndex: 0,
        isAutoRematching: Boolean(replacement),
        cancelledDriverIds: excludedDriverIds,
        dispatchSearchStartedAt: now,
        dispatchAttemptStartedAt: now,
        ...(actor.role === "driver" ? { cancelledBy: "driver", cancellationReason: actor.reason } : {}),
      },
      $unset: { acceptedAt: 1, paymentDeadline: 1 },
      $inc: { reMatchCount: 1 },
    },
    { new: true, ...(session ? { session } : {}) },
    );
  };
  if (replacement && booking.matchingPolicyVersion === H3_DISPATCH_POLICY) {
    const { withH3OfferReservation } = await import("@/lib/h3OfferReservation");
    for (const [index, candidate] of candidates.entries()) {
      const result = await withH3OfferReservation(candidate.driverId, booking._id as Types.ObjectId, claim(candidates.slice(index)));
      if (!result.busy) return result.value;
    }
  } else if (replacement) {
    return claim(candidates)();
  }
  const updatedBooking = await commitUnfulfilledBooking(booking, claim([]));
  if (updatedBooking) {
    try {
      await releaseStudentDiscountReservation(updatedBooking._id, updatedBooking.user);
    } catch (error) {
      console.error("[StateMachine] Error releasing discount after failed rematch:", error);
    }
  }
  return updatedBooking;
}

export interface TransitionContext {
  bookingId: string | Types.ObjectId;
  targetStatus: BookingStatus;
  actorId?: string | Types.ObjectId;
  actorRole: AllowedTransitionRole;
  payload?: Record<string, any>;
  expectedOffer?: DispatchSnapshot;
  commitAcceptance?: (claim: (session: ClientSession) => Promise<IBooking | null>) => Promise<IBooking | null>;
}

export interface TransitionResult {
  success: boolean;
  booking?: IBooking;
  previousStatus?: BookingStatus;
  currentStatus: BookingStatus;
  isDuplicateCall?: boolean;
  message?: string;
  errorCode?: "NOT_FOUND" | "UNAUTHORIZED" | "INVALID_TRANSITION" | "RACE_CONDITION" | "TERMINAL_STATE";
}

/**
 * Valid state transitions mapping. Terminal states have empty target sets.
 */
export const ALLOWED_TRANSITIONS: Record<string, BookingStatus[]> = {
  scheduled: ["requested", "searching_driver", "driver_assigned", "awaiting_payment", "confirmed", "cancelled", "expired"],
  requested: ["searching_driver", "driver_assigned", "awaiting_payment", "confirmed", "cancelled", "expired", "no_drivers_available"],
  searching_driver: ["driver_assigned", "awaiting_payment", "confirmed", "cancelled", "expired", "no_drivers_available"],
  auto_rematching: ["cancelled", "expired", "no_drivers_available"],
  awaiting_payment: ["confirmed", "driver_assigned", "driver_arriving", "driver_arrived", "started", "ride_started", "cancelled", "expired", "payment_failed"],
  confirmed: ["driver_assigned", "driver_arriving", "driver_arrived", "started", "ride_started", "cancelled", "disputed"],
  driver_assigned: ["driver_arriving", "driver_arrived", "started", "ride_started", "cancelled", "disputed"],
  driver_arriving: ["driver_arrived", "started", "ride_started", "cancelled", "disputed"],
  driver_arrived: ["started", "ride_started", "cancelled", "disputed"],
  started: ["ride_in_progress", "completed", "cancelled", "disputed"],
  ride_started: ["ride_in_progress", "completed", "cancelled", "disputed"],
  ride_in_progress: ["completed", "cancelled", "disputed"],

  // Terminal states (no further transitions allowed)
  completed: [],
  cancelled: [],
  expired: [],
  no_drivers_available: [],
  payment_failed: [],
  disputed: [],
};

/**
 * Role-based permission matrix for triggering state transitions.
 */
export const ROLE_TRANSITION_PERMISSIONS: Record<string, AllowedTransitionRole[]> = {
  searching_driver: ["system", "admin"],
  driver_assigned: ["driver", "system", "admin"],
  awaiting_payment: ["driver", "system", "admin"],
  confirmed: ["user", "driver", "system", "admin"],
  driver_arriving: ["driver", "system", "admin"],
  driver_arrived: ["driver", "system", "admin"],
  started: ["driver", "system", "admin"],
  ride_started: ["driver", "system", "admin"],
  ride_in_progress: ["driver", "system", "admin"],
  completed: ["driver", "system", "admin"],
  cancelled: ["user", "driver", "system", "admin"],
  expired: ["system", "admin"],
  no_drivers_available: ["system", "admin"],
  payment_failed: ["system", "user", "admin"],
  disputed: ["user", "driver", "system", "admin"],
};

/**
 * Checks whether a proposed state transition is valid from the current state.
 */
export function isValidTransition(from: BookingStatus, to: BookingStatus): boolean {
  if (from === to) return true; // Idempotent check
  const allowedNext = ALLOWED_TRANSITIONS[from] || [];
  return allowedNext.includes(to);
}

/**
 * Checks whether the specified actor role is authorized to perform the transition.
 */
export function isAuthorizedForTransition(targetStatus: BookingStatus, role: AllowedTransitionRole): boolean {
  const allowedRoles = ROLE_TRANSITION_PERMISSIONS[targetStatus] || ["admin", "system"];
  return allowedRoles.includes(role);
}

/**
 * Executes an atomic, race-condition safe state transition.
 */
export async function transitionBookingState(ctx: TransitionContext): Promise<TransitionResult> {
  const { bookingId, targetStatus, actorId, actorRole, payload = {}, expectedOffer } = ctx;

  const currentBooking = await Booking.findById(bookingId);
  if (!currentBooking) {
    return {
      success: false,
      currentStatus: "requested",
      message: "Booking record not found.",
      errorCode: "NOT_FOUND",
    };
  }

  const currentStatus = currentBooking.status;

  // 1. Role Authorization Check (Guards unauthorized roles from inspecting state via idempotency)
  if (!isAuthorizedForTransition(targetStatus, actorRole)) {
    return {
      success: false,
      previousStatus: currentStatus,
      currentStatus,
      message: `Role '${actorRole}' is not authorized to transition booking to '${targetStatus}'.`,
      errorCode: "UNAUTHORIZED",
    };
  }

  // 2. Driver Ownership Authorization Check
  if (actorRole === "driver") {
    if (!actorId) {
      return {
        success: false,
        previousStatus: currentStatus,
        currentStatus,
        message: "Driver identifier is required for driver transitions.",
        errorCode: "UNAUTHORIZED",
      };
    }
    const driverIdStr = actorId.toString();

    // Acceptance can be first-come among eligible drivers, including for cash rides.
    // Require the exact validated offer; ordinary driver transitions still require assignment.
    const acceptingOffer = expectedOffer && payload.driver?.toString() === driverIdStr &&
      ["requested", "searching_driver", "scheduled"].includes(currentStatus) &&
      ["driver_assigned", "awaiting_payment", "confirmed"].includes(targetStatus);
    if (acceptingOffer) {
      const candidates = (currentBooking.candidateDrivers || []).map(String);
      const declined = (currentBooking.cancelledDriverIds || []).map(String);
      const offered = currentBooking.matchingPolicyVersion === H3_DISPATCH_POLICY
        ? currentH3Offer(currentBooking, driverIdStr)
        : candidates.includes(driverIdStr) || currentBooking.driver?.toString() === driverIdStr ||
          (!currentBooking.driver && candidates.length === 0);
      if (!offered || declined.includes(driverIdStr)) {
        return {
          success: false,
          previousStatus: currentStatus,
          currentStatus,
          message: "This driver no longer has an eligible offer for this ride.",
          errorCode: "UNAUTHORIZED",
        };
      }
    } else if (["driver_assigned", "awaiting_payment"].includes(targetStatus)) {
      if (currentBooking.driver && currentBooking.driver.toString() !== driverIdStr && currentBooking.status !== "requested") {
        return {
          success: false,
          previousStatus: currentStatus,
          currentStatus,
          message: "Ride has already been accepted by another driver.",
          errorCode: "RACE_CONDITION",
        };
      }
    } else if (currentBooking.driver && currentBooking.driver.toString() !== driverIdStr) {
      return {
        success: false,
        previousStatus: currentStatus,
        currentStatus,
        message: "You are not the assigned driver for this ride.",
        errorCode: "UNAUTHORIZED",
      };
    }
  }

  // 3. User Ownership Authorization Check
  if (actorRole === "user") {
    if (!actorId) {
      return {
        success: false,
        previousStatus: currentStatus,
        currentStatus,
        message: "User identifier is required for user transitions.",
        errorCode: "UNAUTHORIZED",
      };
    }
    const userIdStr = actorId.toString();
    if (currentBooking.user.toString() !== userIdStr) {
      return {
        success: false,
        previousStatus: currentStatus,
        currentStatus,
        message: "You are not authorized to modify this booking.",
        errorCode: "UNAUTHORIZED",
      };
    }
  }

  if (expectedOffer && (
    currentStatus !== expectedOffer.status ||
    String(currentBooking.driver || "") !== String(expectedOffer.driver || "") ||
    (currentBooking.currentDriverIndex || 0) !== (expectedOffer.currentDriverIndex || 0) ||
    (expectedOffer.updatedAt && new Date(currentBooking.updatedAt).getTime() !== new Date(expectedOffer.updatedAt).getTime())
  )) {
    return {
      success: false,
      previousStatus: expectedOffer.status,
      currentStatus,
      message: "This booking changed while the request was being processed. Refresh and try again.",
      errorCode: "RACE_CONDITION",
    };
  }

  // 4. Idempotency Check (Only reachable by authorized actors)
  if (currentStatus === targetStatus) {
    return {
      success: true,
      booking: currentBooking,
      previousStatus: currentStatus,
      currentStatus: targetStatus,
      isDuplicateCall: true,
      message: `Booking is already in state '${targetStatus}'.`,
    };
  }

  // 5. Terminal State Check
  if (["completed", "cancelled", "expired", "no_drivers_available"].includes(currentStatus)) {
    return {
      success: false,
      previousStatus: currentStatus,
      currentStatus,
      message: `Cannot transition booking ${bookingId} from terminal state '${currentStatus}' to '${targetStatus}'.`,
      errorCode: "TERMINAL_STATE",
    };
  }

  // 6. Allowed Transition Check
  if (!isValidTransition(currentStatus, targetStatus)) {
    return {
      success: false,
      previousStatus: currentStatus,
      currentStatus,
      message: `Invalid state transition from '${currentStatus}' to '${targetStatus}'.`,
      errorCode: "INVALID_TRANSITION",
    };
  }

  // 7. Atomic Mongo Update for Concurrency Protection
  const updateDoc: Record<string, any> = {
    $set: {
      status: targetStatus,
      ...payload,
    },
  };

  // Set transition timestamps automatically
  const now = new Date();
  if (targetStatus === "driver_assigned" || targetStatus === "awaiting_payment") {
    updateDoc.$set.acceptedAt = updateDoc.$set.acceptedAt || now;
  } else if (targetStatus === "started" || targetStatus === "ride_started") {
    updateDoc.$set.startedAt = updateDoc.$set.startedAt || now;
  } else if (targetStatus === "completed") {
    updateDoc.$set.completedAt = updateDoc.$set.completedAt || now;
    updateDoc.$set.actualDropoffTime = updateDoc.$set.actualDropoffTime || now;
  } else if (targetStatus === "cancelled") {
    updateDoc.$set.cancelledAt = updateDoc.$set.cancelledAt || now;
  }

  const unfulfilled = SEARCHING_BOOKING_STATUSES.includes(currentStatus) &&
    (targetStatus === "expired" || targetStatus === "no_drivers_available");
  const snapshot = expectedOffer ?? (unfulfilled ? currentBooking : undefined);
  const h3Acceptance = actorRole === "driver" && currentBooking.matchingPolicyVersion === H3_DISPATCH_POLICY &&
    snapshot === expectedOffer && expectedOffer && ["requested", "searching_driver"].includes(currentStatus) &&
    ["driver_assigned", "awaiting_payment", "confirmed"].includes(targetStatus);
  const claim = async (session?: ClientSession) => Booking.findOneAndUpdate(
    {
      _id: bookingId,
      ...(snapshot ? dispatchSnapshotFilter(snapshot) : { status: currentStatus }),
      ...(unfulfilled ? { paymentStatus: currentBooking.paymentStatus } : {}),
      ...(h3Acceptance ? {
        matchingPolicyVersion: H3_DISPATCH_POLICY,
        dispatchAttemptStartedAt: { $eq: currentBooking.dispatchAttemptStartedAt, $gt: new Date(Date.now() - DISPATCH_ATTEMPT_MS) },
        dispatchSearchStartedAt: { $eq: currentBooking.dispatchSearchStartedAt, $gt: new Date(Date.now() - DISPATCH_SEARCH_MS) },
      } : {}),
    },
    updateDoc,
    { new: true, ...(session ? { session } : {}) },
  );
  const updatedBooking = unfulfilled ? await commitUnfulfilledBooking(currentBooking, claim)
    : ctx.commitAcceptance && actorRole === "driver" && ["driver_assigned", "awaiting_payment", "confirmed"].includes(targetStatus)
      ? await ctx.commitAcceptance(claim)
      : await claim();

  if (!updatedBooking) {
    const latestBooking = await Booking.findById(bookingId);
    return {
      success: false,
      previousStatus: currentStatus,
      currentStatus: latestBooking?.status || currentStatus,
      message: "State transition failed due to concurrent modification by another request.",
      errorCode: "RACE_CONDITION",
    };
  }

  // Lifecycle side-effects
  if (targetStatus === "completed") {
    try {
      await finalizeStudentDiscountUsage(updatedBooking);
    } catch (err) {
      console.error("[StateMachine] Error finalizing student discount:", err);
    }
    try {
      await processReferralRewardOnRideCompletion(updatedBooking._id);
    } catch (err) {
      console.error("[StateMachine] Error processing referral reward:", err);
    }
  } else if (["cancelled", "expired", "no_drivers_available", "payment_failed"].includes(targetStatus)) {
    try {
      await releaseStudentDiscountReservation(updatedBooking._id, updatedBooking.user);
    } catch (err) {
      console.error("[StateMachine] Error releasing student discount reservation:", err);
    }
  }

  return {
    success: true,
    booking: updatedBooking,
    previousStatus: currentStatus,
    currentStatus: targetStatus,
    isDuplicateCall: false,
  };
}
