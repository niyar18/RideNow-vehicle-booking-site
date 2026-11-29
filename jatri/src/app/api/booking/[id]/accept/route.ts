import { withoutRiderSecrets } from "@/lib/bookingPrivacy";
import { Types } from "mongoose";
import connectDb from "@/lib/db";
import { NextResponse } from "next/server";
import { auth } from "@/auth";
import { emitSocketEvent } from "@/lib/socketServerEmit";
import { evaluateSafetyMatch, isDriverVerifiedWoman, DriverPreference, DriverPassengerPolicy } from "@/lib/safetyMatching";
import Booking from "@/models/booking.model";
import User from "@/models/user.model";
import Vehicle from "@/models/vehicle.model";
import Wallet from "@/models/wallet.model";
import { currentH3Offer, transitionBookingState } from "@/lib/bookingStateMachine";
import { generateSecureOtp } from "@/lib/cryptoOtp";
import { DISPATCH_FRESHNESS_MS, H3_DISPATCH_POLICY } from "@/lib/dispatchRanking";
import { h3VehicleQuery } from "@/lib/h3DriverMatching";
import { MAX_ALLOWED_PLATFORM_DUES } from "@/lib/driverMatchingEngine";

function competingRideFilter(driverId: string, bookingId: string) {
  return {
    driver: new Types.ObjectId(driverId),
    _id: { $ne: bookingId },
    $or: [
      { status: { $in: ["confirmed", "driver_assigned", "driver_arriving", "driver_arrived", "started", "ride_started", "ride_in_progress"] },
        updatedAt: { $gte: new Date(Date.now() - 2 * 60 * 60_000) } },
      { status: "awaiting_payment", updatedAt: { $gte: new Date(Date.now() - 10 * 60_000) } },
    ],
  };
}

class DriverBusy extends Error {
  constructor(readonly bookingId: string) { super("Driver has another active ride"); }
}

function busyResponse(activeRideId: string) {
  return NextResponse.json({
    message: "You already have an active ride. Complete it before accepting another.",
    errorCode: "DRIVER_BUSY", activeRideId,
  }, { status: 409 });
}

export async function POST(
  req: Request,
  context: { params: Promise<{ id: string }> }
) {
  const db = await connectDb();
  if (!db) return NextResponse.json({ message: "Ride acceptance is temporarily unavailable." }, { status: 503 });
  const session = await auth();
  const id = (await context.params).id;

  if (!session?.user?.id) {
    return NextResponse.json({ message: "Unauthorized: Driver login required" }, { status: 401 });
  }

  const userRole = session.user.role;
  if (userRole !== "vendor" && userRole !== "driver" && userRole !== "admin") {
    return NextResponse.json({ message: "Forbidden: Driver or Admin privileges required" }, { status: 403 });
  }

  const actorRole = userRole === "admin" ? "admin" : "driver";
  const actorId = session.user.id;

  const existingBooking = await Booking.findById(id).select("paymentStatus fare pickupOtp driver status candidateDrivers cancelledDriverIds currentDriverIndex updatedAt createdAt user driverPreference matchingPolicyVersion dispatchSearchStartedAt dispatchAttemptStartedAt fareBreakdown vehicle");
  if (!existingBooking) {
    return NextResponse.json({ message: "Booking not found" }, { status: 404 });
  }

  // 1. Idempotency Check: Driver retrying same acceptance request
  if (
    actorId &&
    existingBooking.driver &&
    existingBooking.driver.toString() === actorId.toString() &&
    ["driver_assigned", "awaiting_payment", "confirmed", "driver_arriving", "driver_arrived"].includes(existingBooking.status)
  ) {
    return NextResponse.json({
      success: true,
      message: "Booking already accepted by you.",
      booking: withoutRiderSecrets(existingBooking),
      isDuplicate: true,
    });
  }

  if (!["requested", "searching_driver", "scheduled"].includes(existingBooking.status)) {
    return NextResponse.json({ message: "This ride is no longer available to accept." }, { status: 409 });
  }

  const h3Offer = existingBooking.matchingPolicyVersion === H3_DISPATCH_POLICY;

  // 1.5. Candidate Driver Verification: Ensure this driver was offered/dispatched this ride
  if (actorRole === "driver" && actorId) {
    const candidates: string[] = (existingBooking.candidateDrivers || []).map((c: any) => c.toString());
    const excluded = (existingBooking.cancelledDriverIds || []).map(String);
    const previouslyOffered = h3Offer ? currentH3Offer(existingBooking, actorId)
      : candidates.includes(actorId) || existingBooking.driver?.toString() === actorId ||
        (!existingBooking.driver && candidates.length === 0);
    if (excluded.includes(actorId) || !previouslyOffered) {
      return NextResponse.json(
        {
          message: "You are not an eligible candidate for this ride request.",
          errorCode: "NOT_A_CANDIDATE",
        },
        { status: 403 }
      );
    }

    // 1.6. Women's Safety Matching Invariants Revalidation
    const [acceptingDriver, passengerUser] = await Promise.all([
      User.findById(actorId).select("safetyMatching driverPassengerPolicy isOnline vendorStatus isVendorBlocked lastLocationUpdate lastHeartbeat dispatchBlockedUntil").lean(),
      User.findById((existingBooking as any).user).select("safetyMatching").lean(),
    ]);

    const freshnessLimit = Date.now() - DISPATCH_FRESHNESS_MS;
    if (h3Offer && (!acceptingDriver?.isOnline || acceptingDriver.vendorStatus !== "approved" ||
        acceptingDriver.isVendorBlocked || !acceptingDriver.lastLocationUpdate ||
        new Date(acceptingDriver.lastLocationUpdate).getTime() < freshnessLimit ||
        (acceptingDriver.lastHeartbeat && new Date(acceptingDriver.lastHeartbeat).getTime() < freshnessLimit) ||
        (acceptingDriver.dispatchBlockedUntil && new Date(acceptingDriver.dispatchBlockedUntil) > new Date()))) {
      return NextResponse.json({ message: "Go online and refresh your location before accepting a new offer." }, { status: 409 });
    }

    const driverIsVerified = isDriverVerifiedWoman(acceptingDriver);
    const driverPolicy = ((acceptingDriver as any)?.driverPassengerPolicy || "all_eligible") as DriverPassengerPolicy;
    const passengerEligible = Boolean((passengerUser as any)?.safetyMatching?.womenOnlyEligible);
    const passengerPreference = ((existingBooking as any).driverPreference || "any") as DriverPreference;

    const safetyCheck = evaluateSafetyMatch({
      passengerDriverPreference: passengerPreference,
      driverPassengerPolicy: driverPolicy,
      driverIsVerifiedWoman: driverIsVerified,
      passengerEligibleForWomenOnly: passengerEligible,
    });

    if (!safetyCheck.allowed) {
      return NextResponse.json(
        {
          success: false,
          message: safetyCheck.reason || "Incompatible safety preferences between rider and driver.",
          errorCode: safetyCheck.code || "SAFETY_MATCH_INCOMPATIBLE",
        },
        { status: 403 }
      );
    }
  }

  // 2. Concurrency Safety: Ensure driver is not already committed to another active trip within fresh window
  if (actorId && actorRole === "driver") {
    const activeRide = await Booking.exists(competingRideFilter(actorId, id));
    if (activeRide) return busyResponse(String(activeRide._id));

    // 3. Platform Dues Enforcement: Check if driver has excessive unpaid platform commission from cash rides
    const driverWallet = await Wallet.findOne({ userId: actorId }).select("platformDues");
    if (driverWallet && (driverWallet.platformDues || 0) > MAX_ALLOWED_PLATFORM_DUES) {
      return NextResponse.json(
        {
          success: false,
          errorCode: "EXCESSIVE_PLATFORM_DUES",
          message: `Your account has ₹${driverWallet.platformDues} in unpaid platform commission. Please settle dues in your Driver Wallet to accept new rides.`,
          platformDues: driverWallet.platformDues,
          settleUrl: "/partner/wallet",
        },
        { status: 403 }
      );
    }
  }

  const isPaidOrCash = existingBooking?.paymentStatus === "paid" || existingBooking?.paymentStatus === "cash";
  const targetStatus = isPaidOrCash ? "confirmed" : "awaiting_payment";

  const duration = 15;
  const now = new Date();

  let driverPhone = "";
  let driverVehicleId: any = undefined;
  if (actorId) {
    const [driverUser, driverVehicle] = await Promise.all([
      User.findById(actorId).select("mobileNumber name").lean(),
      Vehicle.findOne(h3Offer && actorRole === "driver"
        ? { _id: existingBooking.vehicle, owner: actorId, ...h3VehicleQuery(existingBooking.fareBreakdown?.vehicleType || "car") }
        : { owner: actorId, status: { $ne: "rejected" } }).select("_id").lean(),
    ]);
    if (driverUser?.mobileNumber) {
      driverPhone = driverUser.mobileNumber;
    }
    if (driverVehicle?._id) {
      driverVehicleId = driverVehicle._id;
    }
  }

  if (h3Offer && actorRole === "driver" && !driverVehicleId) {
    return NextResponse.json({ message: "The vehicle on this offer is no longer available." }, { status: 409 });
  }

  const payload: any = {
    driver: actorId || undefined,
    vehicle: driverVehicleId || undefined,
    driverMobileNumber: driverPhone || "",
    isAutoRematching: false,
    acceptedAt: now,
    paymentDeadline: new Date(Date.now() + 5 * 60 * 1000),
    estimatedDropoffTime: new Date(Date.now() + duration * 60 * 1000),
  };

  if (!existingBooking?.pickupOtp) {
    payload.pickupOtp = generateSecureOtp(4);
    payload.pickupOtpExpires = new Date(Date.now() + 60 * 60 * 1000);
  }

  let transitionRes;
  try {
    transitionRes = await transitionBookingState({
      bookingId: id, targetStatus, actorId, actorRole, expectedOffer: existingBooking, payload,
      commitAcceptance: actorRole === "driver" ? (claim) => db.transaction(async (session) => {
        // Serialize all acceptances for this driver, including when the competing ride isn’t H3.
        // A transaction write conflict retries the check against the committed driver's ride.
        const lock = await User.updateOne({ _id: actorId }, { $inc: { dispatchAcceptanceVersion: 1 } },
          { session, timestamps: false });
        if (lock.matchedCount !== 1) throw new Error("Driver not available");
        const active = await Booking.exists(competingRideFilter(actorId, id)).session(session);
        if (active) throw new DriverBusy(String(active._id));
        return claim(session);
      }) : undefined,
    });
  } catch (error) {
    if (error instanceof DriverBusy) return busyResponse(error.bookingId);
    console.error("Ride acceptance could not be committed:", error);
    return NextResponse.json({ message: "Could not confirm your acceptance. Check your active ride before trying again." }, { status: 503 });
  }

  if (!transitionRes.success) {
    const status = transitionRes.errorCode === "RACE_CONDITION" ? 409 : transitionRes.errorCode === "UNAUTHORIZED" ? 403 : 400;
    return NextResponse.json({ message: transitionRes.message || "Could not accept booking" }, { status });
  }

  const booking = transitionRes.booking!;

  try {
    await emitSocketEvent({
      userId: booking.user.toString(),
      event: "booking-updated",
      data: {
        bookingId: booking._id.toString(),
        status: targetStatus,
        paymentStatus: booking.paymentStatus,
        driver: booking.driver,
        driverMobileNumber: booking.driverMobileNumber,
        pickupOtp: booking.pickupOtp,
      },
      directBookingId: booking._id.toString(),
    });
  } catch (socketErr) {
    console.warn("Socket notification in accept route failed:", socketErr);
  }

  try {
    const { sendPushToUser } = await import("@/lib/webPush");
    await sendPushToUser(booking.user.toString(), {
      title: "Driver Accepted Your Ride! 🚗",
      body: "Your driver is heading to the pickup location.",
      url: `/ride/${booking._id}`,
    });
  } catch (pushErr) {
    console.warn("Push notification error on accept:", pushErr);
  }


  return NextResponse.json({ success: true, booking: withoutRiderSecrets(booking), isDuplicate: transitionRes.isDuplicateCall });
}
