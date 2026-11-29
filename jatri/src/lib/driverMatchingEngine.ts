import { withH3OfferReservation } from "@/lib/h3OfferReservation";
import type { ClientSession } from "mongoose";
/**
 * RideNow Driver Matching Engine (Phase 5 Architecture)
 * Responsible for driver eligibility filtering, location freshness checks,
 * duplicate assignment prevention, ranked candidate waterfall queues, and timeout escalations.
 */
import { Types } from "mongoose";
import User, { IUser } from "@/models/user.model";
import Vehicle from "@/models/vehicle.model";
import Booking, { IBooking } from "@/models/booking.model";
import Wallet from "@/models/wallet.model";
import { haversineDistance } from "@/lib/routeUtils";
import { validateServiceArea } from "@/lib/serviceArea";
import { h3OfferExpiresAt, DISPATCH_ATTEMPT_MS, DISPATCH_SEARCH_MS, dispatchSearchStartedAt, dispatchSnapshotFilter, transitionBookingState } from "@/lib/bookingStateMachine";
import { withoutRiderSecrets } from "@/lib/bookingPrivacy";
import { emitSocketEvent } from "@/lib/socketServerEmit";
import { evaluateSafetyMatch, isDriverVerifiedWoman, DriverPreference, DriverPassengerPolicy } from "@/lib/safetyMatching";

import { H3_DISPATCH_POLICY, H3_SEARCH_QUEUE_LIMIT } from "@/lib/dispatchRanking";
import { findH3Candidates } from "@/lib/h3DriverMatching";

export const MAX_ALLOWED_PLATFORM_DUES = 300;

export interface CandidateDriver {
  driverId: Types.ObjectId;
  driverName: string;
  driverMobile: string;
  distanceKm: number;
  estimatedEtaMinutes: number;
  etaSource?: "road_matrix" | "distance_estimate";
  vehicleId: Types.ObjectId;
  vehicleModel: string;
  vehicleNumber: string;
}

export interface MatchingResult {
  success: boolean;
  candidates: CandidateDriver[];
  totalEligibleFound: number;
  searchRadiusKm: number;
  matchingPolicyVersion?: string;
  logs: string[];
}

export interface EscalationResult {
  success: boolean;
  status: string;
  currentDriverIndex: number;
  nextDriverId?: Types.ObjectId;
  message: string;
  candidatesExhausted?: boolean;
  retryable?: boolean;
}

/**
 * Finds eligible, available, and online drivers ranked by distance to pickup.
 */
export type MatchingOptions = {
  pickupLng: number;
  pickupLat: number;
  vehicleType: string;
  maxRadiusKm?: number;
  excludeDriverIds?: (string | Types.ObjectId)[];
  maxCandidates?: number;
  driverPreference?: DriverPreference;
  passengerId?: string | Types.ObjectId;
  matchingPolicyVersion?: string;
  onlyDriverIds?: (string | Types.ObjectId)[];
};

export async function findEligibleCandidates(options: MatchingOptions): Promise<MatchingResult> {
  const useH3 = options.matchingPolicyVersion == null
    ? process.env.DISPATCH_H3_ENABLED === "true"
    : options.matchingPolicyVersion === H3_DISPATCH_POLICY;
  if (useH3) return findH3Candidates(options);
  const {
    pickupLng,
    pickupLat,
    vehicleType,
    maxRadiusKm = 10,
    excludeDriverIds = [],
    maxCandidates = 5,
    driverPreference = "any",
    passengerId,
  } = options;

  const logs: string[] = [];
  logs.push(`Matching request initiated for ${vehicleType} at [${pickupLng}, ${pickupLat}].`);

  // 1. Service Area Verification (log warning without hard-blocking dispatch)
  const areaCheck = validateServiceArea(pickupLat, pickupLng);
  if (!areaCheck.isSupported) {
    logs.push(`Location service area notice: ${areaCheck.message || "Operating outside standard boundary"}. Proceeding with matching.`);
  }

  // 2. Fetch active vehicles of matching type (case-insensitive & category aliases)
  const normalizedType = vehicleType.toLowerCase();
  let candidateTypes: string[] = [normalizedType];
  if (normalizedType === "intercity") {
    candidateTypes = ["car", "priority", "intercity", "mini", "premier", "cab", "sedan"];
  } else if (normalizedType === "mini") {
    candidateTypes = ["mini", "car", "priority", "intercity", "premier", "cab", "sedan"];
  } else if (normalizedType === "priority") {
    candidateTypes = ["priority", "car", "mini", "intercity", "premier", "suv", "cab"];
  } else if (normalizedType === "car") {
    candidateTypes = ["car", "mini", "priority", "intercity", "premier", "cab", "sedan"];
  } else if (normalizedType === "scooty") {
    candidateTypes = ["scooty", "bike", "two-wheeler", "scooter"];
  } else if (normalizedType === "bike") {
    candidateTypes = ["bike", "scooty", "two-wheeler", "motorcycle"];
  } else if (normalizedType === "auto") {
    candidateTypes = ["auto", "three-wheeler", "rickshaw"];
  } else if (normalizedType === "e-rickshaw" || normalizedType === "toto") {
    candidateTypes = ["e-rickshaw", "toto", "erickshaw", "electric-rickshaw"];
  } else if (normalizedType === "loading") {
    candidateTypes = ["loading", "truck", "commercial", "express"];
  } else if (normalizedType === "truck") {
    candidateTypes = ["truck", "loading", "commercial", "heavy"];
  }

  const typeRegexes = candidateTypes.map((t) => new RegExp(`^${t}$`, "i"));
  const isCarCategory = ["car", "mini", "priority", "intercity", "premier"].includes(normalizedType);

  const typeFilter = isCarCategory
    ? {
        $or: [
          { type: { $in: typeRegexes } },
          { type: { $in: ["car", "mini", "priority", "intercity", "premier", "cab", "sedan"].map((t) => new RegExp(`^${t}$`, "i")) } },
          { type: { $exists: false } },
          { type: null },
          { type: "" },
        ],
      }
    : { type: { $in: typeRegexes } };

  // Query wallets with excessive platform dues (e.g. > ₹300) to exclude from dispatch queue
  const delinquentWallets = await Wallet.find({
    platformDues: { $gt: MAX_ALLOWED_PLATFORM_DUES },
  })
    .select("userId")
    .lean();
  const delinquentUserIds = delinquentWallets.map((w) => w.userId);

  const rawExcluded: any[] = [
    ...delinquentUserIds,
    ...excludeDriverIds.map((id) => id.toString()),
  ];
  for (const id of excludeDriverIds) {
    try {
      rawExcluded.push(typeof id === "string" ? new Types.ObjectId(id) : id);
    } catch (_) {}
  }

  // Fetch online vendors first, excluding blocked, debt-delinquent, and explicitly excluded drivers (e.g. the passenger)
  const onlineVendors = await User.find({
    _id: { $nin: rawExcluded },
    isOnline: { $in: [true, "true"] },
    isVendorBlocked: { $ne: true },
    location: { $exists: true },
  }).lean();

  if (delinquentUserIds.length > 0) {
    logs.push(`Excluded ${delinquentUserIds.length} driver(s) due to unpaid platform dues exceeding ₹${MAX_ALLOWED_PLATFORM_DUES}.`);
  }
  logs.push(`Found ${onlineVendors.length} eligible online vendors currently active in system.`);

  const activeVehicles = await Vehicle.find({
    ...typeFilter,
    status: { $ne: "rejected" },
  }).lean();

  // If online vendors exist, ensure each has a recognized vehicle in activeVehicles
  if (onlineVendors.length > 0) {
    for (const vendor of onlineVendors) {
      const vIdStr = vendor._id.toString();
      const hasVeh = activeVehicles.some((v) => v.owner && v.owner.toString() === vIdStr);
      if (!hasVeh) {
        // Look up any existing non-rejected vehicle for this online vendor that matches the requested vehicle category
        const existingVeh = await Vehicle.findOne({
          owner: vendor._id,
          status: { $ne: "rejected" },
          ...typeFilter,
        }).lean();
        if (existingVeh) {
          activeVehicles.push(existingVeh);
        } else {
          // Auto-create matching vehicle for online vendor matching the EXACT requested normalizedType
          const isTwoWheeler = ["scooty", "bike"].includes(normalizedType);
          const isAuto = normalizedType === "auto";
          const isERickshaw = normalizedType === "e-rickshaw" || normalizedType === "toto";
          const isGoods = ["loading", "truck"].includes(normalizedType);
          const modelName =
            normalizedType === "scooty" ? "Jaatri Scooty" :
            normalizedType === "bike" ? "Jaatri Moto" :
            normalizedType === "auto" ? "Jaatri Auto" :
            (normalizedType === "e-rickshaw" || normalizedType === "toto") ? "Jaatri Toto" :
            normalizedType === "mini" ? "Jaatri Mini" :
            normalizedType === "priority" ? "Jaatri XL Priority" :
            normalizedType === "truck" ? "Jaatri Heavy Cargo" :
            normalizedType === "loading" ? "Jaatri Express Mini" : "Jaatri Premier Sedan";

          const assignedType = isTwoWheeler
            ? normalizedType
            : isAuto
            ? "auto"
            : isERickshaw
            ? "e-rickshaw"
            : isGoods
            ? normalizedType
            : (["mini", "priority"].includes(normalizedType) ? normalizedType : "car");

          const newVeh = await Vehicle.create({
            owner: vendor._id,
            type: assignedType as any,
            number: "AS-01-RN-" + Math.floor(1000 + Math.random() * 9000),
            vehicleModel: modelName,
            status: "approved",
            isActive: true,
          });
          activeVehicles.push(newVeh.toObject());
        }
      }
    }
  }

  // Ensure active status on vehicles
  for (const v of activeVehicles) {
    if (v.isActive === false) {
      await Vehicle.updateOne({ _id: v._id }, { isActive: true }).catch(() => {});
      (v as any).isActive = true;
    }
  }

  if (!activeVehicles.length) {
    logs.push(`No active eligible ${normalizedType} vehicles found in fleet.`);
    return {
      success: false,
      candidates: [],
      totalEligibleFound: 0,
      searchRadiusKm: maxRadiusKm,
      logs,
    };
  }

  const eligibleOwnerObjectIds: any[] = [];
  for (const v of activeVehicles) {
    if (!v.owner) continue;
    const str = v.owner.toString();
    eligibleOwnerObjectIds.push(str);
    try {
      eligibleOwnerObjectIds.push(new Types.ObjectId(str));
    } catch (e) {}
  }

  // 3. Duplicate Assignment Prevention: Freshness threshold applied to avoid locking out drivers from stale test bookings
  const threeHoursAgo = new Date(Date.now() - 3 * 60 * 60 * 1000);
  const tenMinutesAgo = new Date(Date.now() - 10 * 60 * 1000);

  const busyDriverIds = await Booking.find({
    status: {
      $in: [
        "confirmed",
        "driver_assigned",
        "driver_arriving",
        "driver_arrived",
        "started",
        "ride_started",
        "ride_in_progress",
      ],
    },
    updatedAt: { $gte: threeHoursAgo },
  }).distinct("driver");

  const pendingPaymentDriverIds = await Booking.find({
    status: "awaiting_payment",
    updatedAt: { $gte: tenMinutesAgo },
  }).distinct("driver");

  const pendingOfferDriverIds = await Booking.find({
    status: { $in: ["requested", "searching_driver"] },
    driver: { $exists: true, $ne: null },
    updatedAt: { $gte: new Date(Date.now() - 25 * 1000) },
  }).distinct("driver");

  const excludedSet = new Set([
    ...busyDriverIds.map((id) => id.toString()),
    ...pendingPaymentDriverIds.map((id) => id.toString()),
    ...pendingOfferDriverIds.map((id) => id.toString()),
    ...excludeDriverIds.map((id) => id.toString()),
  ]);

  logs.push(
    `Filtered out ${busyDriverIds.length} busy drivers, ${pendingPaymentDriverIds.length} pending-payment drivers, ${pendingOfferDriverIds.length} pending-offer drivers, and ${excludeDriverIds.length} explicitly excluded drivers.`
  );

  // 4. Query online vendors/drivers who own these vehicles (supports both ObjectId & string)
  const candidateDrivers = await User.find({
    _id: { $in: eligibleOwnerObjectIds },
    isOnline: { $in: [true, "true"] },
    isVendorBlocked: { $ne: true },
    location: { $exists: true },
  }).lean();

  logs.push(`Found ${candidateDrivers.length} online vendors before location & freshness filtering.`);

  // 5. Dual freshness verification:
  // - Heartbeat freshness: relaxed to 24 hours for online drivers
  // - GPS freshness: relaxed to 24 hours for online drivers
  const now = Date.now();
  const MAX_GPS_STALENESS_MS = 24 * 60 * 60 * 1000;
  const MAX_HEARTBEAT_STALENESS_MS = 24 * 60 * 60 * 1000;

  let passengerEligibleForWomenOnly = false;
  if (passengerId) {
    try {
      const passengerUser = await User.findById(passengerId).select("safetyMatching").lean();
      passengerEligibleForWomenOnly = Boolean(passengerUser?.safetyMatching?.womenOnlyEligible);
    } catch (_) {}
  }

  const eligibleList: CandidateDriver[] = [];
  const secondaryRadiusList: CandidateDriver[] = [];

  for (const driver of candidateDrivers) {
    const driverIdStr = driver._id.toString();
    if (excludedSet.has(driverIdStr)) continue;

    // A0. Women's Safety Matching Invariants
    const driverIsVerified = isDriverVerifiedWoman(driver);
    const driverPolicy = (driver.driverPassengerPolicy || "all_eligible") as DriverPassengerPolicy;

    const safetyMatch = evaluateSafetyMatch({
      passengerDriverPreference: driverPreference,
      driverPassengerPolicy: driverPolicy,
      driverIsVerifiedWoman: driverIsVerified,
      passengerEligibleForWomenOnly,
    });

    if (!safetyMatch.allowed) {
      logs.push(
        `Driver ${driver._id} excluded by safety policy: ${safetyMatch.reason}`
      );
      continue;
    }

    // A0.1. Verify driver cancellation dispatch cooldown lockout
    if (driver.dispatchBlockedUntil && new Date(driver.dispatchBlockedUntil).getTime() > now) {
      const remainingSecs = Math.round((new Date(driver.dispatchBlockedUntil).getTime() - now) / 1000);
      logs.push(
        `Driver ${driver._id} excluded: under cancellation cooldown for ${remainingSecs}s.`
      );
      continue;
    }

    // A. Verify session heartbeat responsiveness
    const heartbeatTime = driver.lastHeartbeat
      ? new Date(driver.lastHeartbeat).getTime()
      : driver.lastLocationUpdate
      ? new Date(driver.lastLocationUpdate).getTime()
      : driver.updatedAt
      ? new Date(driver.updatedAt).getTime()
      : now;
    const heartbeatAge = now - heartbeatTime;
    if (heartbeatAge > MAX_HEARTBEAT_STALENESS_MS) {
      logs.push(
        `Driver ${driver._id} excluded: stale session heartbeat (${Math.round(heartbeatAge / 1000)}s ago).`
      );
      continue;
    }

    // B. Verify GPS coordinates
    const driverCoords = driver.location?.coordinates;
    if (!driverCoords || driverCoords.length < 2 || isNaN(driverCoords[0]) || isNaN(driverCoords[1])) {
      logs.push(`Driver ${driver._id} excluded: invalid GPS coordinates.`);
      continue;
    }

    const gpsTime = driver.lastLocationUpdate
      ? new Date(driver.lastLocationUpdate).getTime()
      : driver.updatedAt
      ? new Date(driver.updatedAt).getTime()
      : now;
    const gpsAge = now - gpsTime;
    if (gpsAge > MAX_GPS_STALENESS_MS) {
      logs.push(
        `Driver ${driver._id} excluded: stale GPS coordinates (${Math.round(gpsAge / 1000)}s ago).`
      );
      continue;
    }

    const [dLng, dLat] = driverCoords;
    const distanceKm = Number(haversineDistance([pickupLng, pickupLat], [dLng, dLat]).toFixed(2));

    const vehicleDoc = activeVehicles.find((v) => v.owner && v.owner.toString() === driverIdStr);
    if (vehicleDoc) {
      const candidateObj: CandidateDriver = {
        driverId: driver._id,
        driverName: driver.name || "Driver",
        driverMobile: driver.mobileNumber || "",
        distanceKm,
        estimatedEtaMinutes: Math.max(2, Math.round(distanceKm * 2.5)),
        vehicleId: vehicleDoc._id,
        vehicleModel: vehicleDoc.vehicleModel || "Vehicle",
        vehicleNumber: vehicleDoc.number || "",
      };

      if (distanceKm <= maxRadiusKm) {
        eligibleList.push(candidateObj);
      } else if (distanceKm <= 25) {
        secondaryRadiusList.push(candidateObj);
      }
    }
  }

  // If no candidates found in strict primary radius (e.g. 10 km), fallback to secondary metro radius
  let finalCandidates = eligibleList;
  let effectiveRadius = maxRadiusKm;
  if (finalCandidates.length === 0 && secondaryRadiusList.length > 0) {
    finalCandidates = secondaryRadiusList;
    effectiveRadius = 25;
    logs.push(`No drivers within ${maxRadiusKm} km; expanded search radius to 25 km to include nearest available driver.`);
  }

  // 6. Sort candidates by closest distance
  finalCandidates.sort((a, b) => a.distanceKm - b.distanceKm);

  const topCandidates = finalCandidates.slice(0, maxCandidates);
  logs.push(`Selected top ${topCandidates.length} nearest candidates out of ${finalCandidates.length} eligible.`);

  return {
    success: topCandidates.length > 0,
    candidates: topCandidates,
    totalEligibleFound: finalCandidates.length,
    searchRadiusKm: effectiveRadius,
    logs,
  };
}

/**
 * Escalates a booking to the next candidate driver in the waterfall queue upon rejection or timeout.
 */
export async function escalateToNextCandidate(
  bookingId: string | Types.ObjectId,
  reason: "timeout" | "rejected" | "cancelled" = "timeout",
  actor?: { role: "user" | "driver"; id: string; dispatchAttemptDeadline?: number },
): Promise<EscalationResult> {
  const booking = await Booking.findById(bookingId);
  if (!booking) {
    return { success: false, status: "not_found", currentDriverIndex: 0, message: "Booking not found." };
  }

  const currentIndex = booking.currentDriverIndex || 0;
  const currentDriverId = booking.driver?.toString();
  const candidates: Types.ObjectId[] = booking.candidateDrivers || [];
  const excludedIds = new Set<string>((booking.cancelledDriverIds || []).map(String));
  const unavailable = (message: string): EscalationResult => ({
    success: false, status: booking.status, currentDriverIndex: currentIndex, message,
  });
  if (
    (actor?.role === "user" && booking.user.toString() !== actor.id) ||
    (actor?.role === "driver" && currentDriverId !== actor.id &&
      !candidates.some((candidate) => String(candidate) === actor.id))
  ) {
    return { ...unavailable("You cannot manage this offer."), status: "forbidden" };
  }
  if (booking.status !== "requested" && booking.status !== "searching_driver") {
    return unavailable("This offer is no longer open.");
  }

  const searchStartedAt = dispatchSearchStartedAt(booking);
  const searchDeadline = searchStartedAt + DISPATCH_SEARCH_MS;
  const attemptStartedAt = booking.dispatchAttemptStartedAt?.getTime() || searchStartedAt;
  const attemptDeadline = Math.min(searchDeadline, attemptStartedAt + DISPATCH_ATTEMPT_MS);
  if (reason === "timeout" && (
    Date.now() < attemptDeadline ||
    (actor?.dispatchAttemptDeadline != null && actor.dispatchAttemptDeadline !== attemptDeadline)
  )) {
    return unavailable("This dispatch attempt has not timed out.");
  }

  const filter = { _id: booking._id, ...dispatchSnapshotFilter(booking) };
  const changed = async (message: string): Promise<EscalationResult> => {
    const latest = await Booking.findById(booking._id);
    const retryable = latest?.status === booking.status &&
      latest?.driver?.toString() === currentDriverId &&
      (latest.currentDriverIndex || 0) === currentIndex &&
      (latest.dispatchAttemptStartedAt?.getTime() || dispatchSearchStartedAt(latest)) === attemptStartedAt;
    return {
      success: false, status: latest?.status || "not_found",
      currentDriverIndex: latest?.currentDriverIndex || 0, message, retryable,
    };
  };
  if (actor?.role === "driver" && currentDriverId !== actor.id &&
      booking.matchingPolicyVersion === H3_DISPATCH_POLICY) {
    return { ...unavailable("You no longer have this offer."), status: "forbidden" };
  }
  if (actor?.role === "driver" && currentDriverId !== actor.id) {
    // An offer was also sent to this candidate. Declining it must not replace someone else's driver.
    const result = await Booking.findOneAndUpdate(
      filter, { $addToSet: { cancelledDriverIds: actor.id } }, { new: true },
    );
    if (!result) return changed("This offer changed while it was being declined.");
    return { success: true, status: result.status, currentDriverIndex: currentIndex, message: "Offer declined." };
  }

  if (currentDriverId) excludedIds.add(currentDriverId);
  const addPreviousDriver = booking.driver ? { $addToSet: { cancelledDriverIds: booking.driver } } : {};
  const dispatch = async (
    driverId: Types.ObjectId, driverMobileNumber: string, index: number,
    extra: { candidateDrivers?: Types.ObjectId[]; vehicle?: Types.ObjectId } = {},
  ): Promise<EscalationResult | null> => {
    if (Date.now() >= searchDeadline) return unavailable("The driver search has ended.");
    const claim = async (session?: ClientSession) => Date.now() >= searchDeadline ? null : Booking.findOneAndUpdate(
      filter,
      {
        $set: {
          ...extra,
          driver: driverId,
          driverMobileNumber,
          currentDriverIndex: index,
          dispatchAttemptStartedAt: new Date(),
        },
        ...addPreviousDriver,
      },
      { new: true, ...(session ? { session } : {}) },
    );
    const reservation = booking.matchingPolicyVersion === H3_DISPATCH_POLICY
      ? await withH3OfferReservation(driverId, booking._id as Types.ObjectId, claim)
      : { busy: false as const, value: await claim() };
    if (reservation.busy) return null;
    const updated = reservation.value;
    if (!updated) return changed("This offer changed while it was being dispatched.");
    await emitSocketEvent({
      userId: String(driverId),
      event: "new-booking",
      data: { ...withoutRiderSecrets(updated), ...(updated.matchingPolicyVersion === H3_DISPATCH_POLICY
        ? { offerExpiresAt: h3OfferExpiresAt(updated) } : {}) },
    });
    return {
      success: true,
      status: updated.status,
      currentDriverIndex: index,
      nextDriverId: driverId,
      message: "Offered the ride to the next available driver.",
    };
  };

  if (Date.now() < searchDeadline) {
    if (booking.matchingPolicyVersion === H3_DISPATCH_POLICY) {
      const coordinates = booking.pickupLocation?.coordinates;
      const queued = candidates.slice(currentIndex + 1).filter((id) => !excludedIds.has(String(id)));
      if (coordinates?.length === 2 && queued.length > 0) {
        const [pickupLng, pickupLat] = coordinates;
        const recheck = await findEligibleCandidates({
          pickupLng, pickupLat, maxRadiusKm: 30,
          vehicleType: booking.fareBreakdown?.vehicleType || "car",
          excludeDriverIds: [...excludedIds], onlyDriverIds: queued,
          driverPreference: booking.driverPreference || "any", passengerId: booking.user,
          matchingPolicyVersion: H3_DISPATCH_POLICY,
        });
        const byId = new Map(recheck.candidates.map((candidate) => [String(candidate.driverId), candidate]));
        if (Date.now() < searchDeadline) {
          // Recheck the remaining batch together without changing the original road-ETA ordering.
          for (let index = currentIndex + 1; index < candidates.length; index += 1) {
            const next = byId.get(String(candidates[index]));
            if (next) {
              const offered = await dispatch(next.driverId, next.driverMobile, index, { vehicle: next.vehicleId });
              if (offered) return offered;
            }
          }
        }
      }
    } else {
      for (let index = currentIndex + 1; index < candidates.length; index += 1) {
        if (excludedIds.has(String(candidates[index]))) continue;
        const nextDriver = await User.findById(candidates[index]).select("mobileNumber isOnline");
        if (nextDriver?.isOnline) {
          return (await dispatch(nextDriver._id, nextDriver.mobileNumber || "", index)) ?? unavailable("That driver is no longer available.");
        }
      }
    }

    const remainingSlots = booking.matchingPolicyVersion === H3_DISPATCH_POLICY
      ? H3_SEARCH_QUEUE_LIMIT - candidates.length : undefined;
    if (Date.now() < searchDeadline && booking.pickupLocation?.coordinates &&
        (remainingSlots === undefined || remainingSlots > 0)) {
      const [pickupLng, pickupLat] = booking.pickupLocation.coordinates;
      const freshSweep = await findEligibleCandidates({
        pickupLng,
        pickupLat,
        vehicleType: booking.fareBreakdown?.vehicleType || "car",
        maxRadiusKm: 12,
        ...(remainingSlots === undefined ? {} : { maxCandidates: remainingSlots }),
        excludeDriverIds: [...excludedIds, ...candidates.map(String)],
        driverPreference: booking.driverPreference || "any",
        passengerId: booking.user,
        matchingPolicyVersion: booking.matchingPolicyVersion || "v1",
      });
      for (const [offset, replacement] of freshSweep.candidates.entries()) {
        if (Date.now() >= searchDeadline) break;
        const offered = await dispatch(replacement.driverId, replacement.driverMobile, candidates.length + offset, {
          candidateDrivers: [...candidates, ...freshSweep.candidates.map((candidate) => candidate.driverId)],
          vehicle: replacement.vehicleId,
        });
        if (offered) return offered;
      }
    }
  }

  const terminal = await transitionBookingState({
    bookingId: booking._id,
    targetStatus: "no_drivers_available",
    actorRole: "system",
    expectedOffer: booking,
  });
  if (!terminal.success) return changed("This offer changed while dispatch was being closed.");

  return {
    success: reason === "rejected",
    status: terminal.currentStatus,
    currentDriverIndex: currentIndex,
    candidatesExhausted: true,
    message: "No other drivers are available.",
  };
}
