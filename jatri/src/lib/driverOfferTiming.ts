/** H3 sends one epoch-ms deadline. No deadline means a legacy offer. */
export function driverOfferDeadline(offer: { offerExpiresAt?: unknown } | null | undefined) {
  const value = offer?.offerExpiresAt;
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

export function driverOfferSecondsRemaining(deadline: number, now = Date.now()) {
  return Math.max(0, Math.ceil((deadline - now) / 1000));
}

export function driverOfferExpired(offer: { offerExpiresAt?: unknown } | null | undefined, now = Date.now()) {
  const deadline = driverOfferDeadline(offer);
  return deadline !== null && deadline <= now;
}
