import { H3_DISPATCH_POLICY } from "@/lib/dispatchRanking";
import type { IBooking } from "@/models/booking.model";
import type { IVehicle } from "@/models/vehicle.model";
import { h3OfferExpiresAt, canRematchBooking, commitBookingRematch } from "@/lib/bookingStateMachine";
import { findEligibleCandidates } from "@/lib/driverMatchingEngine";
import { withoutRiderSecrets } from "@/lib/bookingPrivacy";
import { emitSocketEvent } from "@/lib/socketServerEmit";

export async function rematchBooking(
  booking: IBooking,
  actor: { role: "user" | "driver"; id: string; reason?: string },
) {
  if (!canRematchBooking(booking.status, actor.role)) return null;
  const excluded = new Set((booking.cancelledDriverIds || []).map(String));
  if (booking.driver) excluded.add(String(booking.driver));

  const coordinates = booking.pickupLocation?.coordinates;
  const maxRadiusKm = actor.role === "driver" ? 10 : 15;
  const match = coordinates?.length === 2
    ? await findEligibleCandidates({
        pickupLng: Number(coordinates[0]),
        pickupLat: Number(coordinates[1]),
        vehicleType: booking.fareBreakdown?.vehicleType || (booking.vehicle as Partial<IVehicle> | undefined)?.type || "car",
        maxRadiusKm,
        excludeDriverIds: [...excluded],
        driverPreference: booking.driverPreference || "any",
        passengerId: booking.user,
        matchingPolicyVersion: booking.matchingPolicyVersion || "v1",
        maxCandidates: 5,
      })
    : null;
  const candidates = (match?.candidates || []).filter((candidate) => candidate.distanceKm <= maxRadiusKm);
  const updatedBooking = await commitBookingRematch(booking, actor, candidates, [...excluded]);
  if (!updatedBooking) return null;

  const replacement = candidates.find((candidate) => String(candidate.driverId) === String(updatedBooking.driver));
  if (replacement) {
    await emitSocketEvent({
      userId: replacement.driverId.toString(),
      event: "new-booking",
      data: { ...withoutRiderSecrets(updatedBooking), ...(updatedBooking.matchingPolicyVersion === H3_DISPATCH_POLICY
        ? { offerExpiresAt: h3OfferExpiresAt(updatedBooking) } : {}) },
    });
  }

  // Use only the committed ride status. Sending "cancelled" to the old driver
  // would also mark the shared booking room terminal on the socket gateway.
  await emitSocketEvent({
    userId: updatedBooking.user.toString(),
    event: replacement ? "auto-rematch-success" : "booking-updated",
    directBookingId: updatedBooking._id.toString(),
    data: {
      bookingId: updatedBooking._id.toString(),
      status: updatedBooking.status,
      ...(replacement ? { newDriverName: replacement.driverName } : {}),
    },
  });
  return { booking: updatedBooking, replacement };
}
