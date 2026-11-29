"use client";



import { PartnerPageTitle, PartnerWorkspaceNav, partnerSecondaryAction } from "@/features/partner/components/PartnerWorkspace";
import { useEffect, useRef, useState } from "react";
import axios from "axios";
import Link from "next/link";
import { motion } from "framer-motion";
import { driverOfferDeadline, driverOfferExpired, driverOfferSecondsRemaining } from "@/lib/driverOfferTiming";
import AccessibleDialog from "@/shared/components/AccessibleDialog";
import {
  MapPin,
  Navigation,
  Loader2,
  IndianRupee,
  Clock,
  Zap,
} from "lucide-react";
import { getSocket } from "@/lib/socket";
import { useRouter } from "next/navigation";

type Booking = {
  _id: string;
  pickupAddress: string;
  dropAddress: string;
  fare: number;
  createdAt: string;
  offerExpiresAt?: number;
};

export default function VendorPendingPage() {
  const router = useRouter();
  const [bookings, setBookings] = useState<Booking[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  const [action, setAction] = useState<{ id: string; kind: "accept" | "decline" } | null>(null);
  const actionRef = useRef<typeof action>(null);
  const dismissed = useRef(new Set<string>());
  const uncertain = useRef(new Set<string>());
  const [actionError, setActionError] = useState("");
  const [activeDispatch, setActiveDispatch] = useState<Booking | null>(null);
  const [timeLeft, setTimeLeft] = useState<number>(45);

  const fetchPendingBookings = async () => {
    try {
      const res = await axios.get("/api/partner/bookings/pending");
      const list: Booking[] = (res.data.bookings || []).filter((item: Booking) => !dismissed.current.has(item._id) && !driverOfferExpired(item));
      setLoadError(false);
      setBookings(list);
      if (!actionRef.current && list.length > 0) setActiveDispatch((current) => current ? (list.find((offer) => offer._id === current._id && driverOfferDeadline(offer) !== null) ?? current) : list[0]);
    } catch {
      setLoadError(true);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    fetchPendingBookings();
    const interval = setInterval(fetchPendingBookings, 10000);
    return () => clearInterval(interval);
  }, []);

  useEffect(() => {
    const socket = getSocket();

    const handleNewBooking = (booking: Booking) => {
      if (dismissed.current.has(booking._id) || driverOfferExpired(booking)) return;
      setBookings((prev) => [booking, ...prev.filter((item) => item._id !== booking._id)]);
      if (!actionRef.current) setActiveDispatch((current) => current ?? booking);
    };

    const handleBookingUpdated = (data: any) => {
      setBookings((prev) => prev.filter((b) => b._id !== data.bookingId));
      if (activeDispatch?._id === data.bookingId && actionRef.current?.id !== data.bookingId) {
        setActiveDispatch(null);
      }
    };

    socket.on("new-booking", handleNewBooking);
    socket.on("booking-updated", handleBookingUpdated);

    return () => {
      socket.off("new-booking", handleNewBooking);
      socket.off("booking-updated", handleBookingUpdated);
    };
  }, [activeDispatch?._id]);

  const respondToOffer = async (bookingId: string, kind: "accept" | "decline") => {
    if (actionRef.current || driverOfferExpired(activeDispatch?._id === bookingId ? activeDispatch : bookings.find((b) => b._id === bookingId))) return;
    const current = { id: bookingId, kind };
    actionRef.current = current;
    setAction(current);
    setActionError("");
    try {
      const response = kind === "accept"
        ? await axios.post(`/api/booking/${bookingId}/accept`, undefined, { timeout: 12_000 })
        : await axios.post("/api/partner/bookings/dispatch-next", { bookingId }, { timeout: 12_000 });
      if (response.data?.success !== true) throw new Error("Offer response not confirmed");
      dismissed.current.add(bookingId);
      setBookings((prev) => prev.filter((b) => b._id !== bookingId));
      setActiveDispatch((prev) => prev?._id === bookingId ? null : prev);
      if (kind === "accept") router.push("/partner/active-ride");
    } catch {
      uncertain.current.add(bookingId);
      setActionError(kind === "accept"
        ? "Couldn’t confirm acceptance. Check Active ride before accepting again."
        : "Couldn’t confirm that the offer was declined. Refresh requests to check.");
    } finally {
      actionRef.current = null;
      setAction(null);
    }
  };

  const activeOfferId = activeDispatch?._id;
  const h3Deadline = driverOfferDeadline(activeDispatch);
  useEffect(() => {
    if (!activeOfferId) return;
    const deadline = h3Deadline ?? Date.now() + 45_000;
    let timer: ReturnType<typeof setInterval>;
    const tick = () => {
      const remaining = driverOfferSecondsRemaining(deadline);
      setTimeLeft(remaining);
      if (remaining === 0) {
        clearInterval(timer);
        // H3 expiry is already authoritative; never turn it into a competing
        // decline or interfere with an acceptance whose response is pending.
        if (h3Deadline === null && !actionRef.current && !uncertain.current.has(activeOfferId)) {
          void respondToOffer(activeOfferId, "decline");
        }
      }
    };
    timer = setInterval(tick, 250);
    tick();
    return () => clearInterval(timer);
  }, [activeOfferId, h3Deadline]);

  const pendingLabel = (id: string, kind: "accept" | "decline") => action?.id === id && action.kind === kind;

  return (
    <div className="min-h-screen bg-[var(--background)] text-[var(--text-primary)]">
      <PartnerWorkspaceNav current="requests" />
      <main className="mx-auto max-w-5xl px-4 py-6 sm:px-6 sm:py-9">
        <PartnerPageTitle label="Driver workspace" title="Ride requests" description="Review the pickup, drop-off and fare before accepting an offer." />
        {actionError && !activeDispatch && <div className="mb-4 rounded-[8px] bg-[var(--surface-subtle)] p-3 text-sm">
          <p role="alert">{actionError}</p>
          <Link href="/partner/active-ride" className="inline-flex min-h-11 items-center font-semibold underline">Check active ride</Link>
        </div>}
        {loadError && <div className="mb-4 rounded-lg border border-[var(--border-default)] p-4">
          <p role="alert" className="mb-2 text-sm">Couldn’t refresh ride requests. Check your connection and try again.</p>
          <button type="button" className={partnerSecondaryAction} onClick={() => { setLoading(true); setLoadError(false); void fetchPendingBookings(); }}>Refresh requests</button>
        </div>}
        {loading ? (
          <div role="status" className="flex items-center justify-center gap-2 py-20 text-sm text-[var(--text-secondary)]">
            <Loader2 aria-hidden="true" className="size-5 motion-safe:animate-spin" />
            Checking for ride requests…
          </div>
        ) : bookings.length === 0 ? !loadError && (
          <div className="bg-[var(--surface-raised)] rounded-[14px] border border-[var(--border-default)] p-8 sm:p-16 text-center ">
            <h2 className="text-lg font-semibold">No requests right now</h2>
            <p className="mt-1 text-sm text-[var(--text-secondary)]">New offers will appear here while you are online.</p>
          </div>
        ) : (
          <div className="grid items-start gap-4 md:grid-cols-2">
            {bookings.map((booking) => (
              <motion.div
                key={booking._id}
                initial={{ opacity: 0, y: 15 }}
                animate={{ opacity: 1, y: 0 }}
                transition={{ duration: 0.25 }}
                className="only:col-span-full bg-[var(--surface-raised)] rounded-[14px] border border-[var(--border-default)] p-4 sm:p-6 transition"
              >
                <div className="flex h-full flex-col justify-between gap-5">

                  {/* Left Info */}
                  <div className="flex-1 space-y-4 sm:space-y-6">
                    <div className="flex gap-3 sm:gap-4">
                      <div className="bg-[var(--surface-subtle)] p-2.5 sm:p-3 rounded-[8px] flex items-center justify-center shrink-0 border border-[var(--border-default)]">
                        <MapPin size={18} className="text-[var(--accent-ink)]" />
                      </div>
                      <div className="min-w-0">
                        <p className="text-[10px] sm:text-xs uppercase text-[var(--accent-ink)] mb-0.5 sm:mb-1 font-bold tracking-wider">
                          Pickup Location
                        </p>
                        <p className="text-[var(--text-primary)] font-semibold text-xs sm:text-base leading-snug">
                          {booking.pickupAddress}
                        </p>
                      </div>
                    </div>

                    <div className="flex gap-3 sm:gap-4">
                      <div className="bg-[#992f22]/10 dark:bg-[#ffab9c]/20 p-2.5 sm:p-3 rounded-[8px] flex items-center justify-center shrink-0 border border-[#992f22]/20 dark:border-[#ffab9c]/30">
                        <Navigation size={18} className="text-[#992f22] dark:text-[#ffab9c]" />
                      </div>
                      <div className="min-w-0">
                        <p className="text-[10px] sm:text-xs uppercase text-[#992f22] dark:text-[#ffab9c] mb-0.5 sm:mb-1 font-bold tracking-wider">
                          Drop Location
                        </p>
                        <p className="text-[var(--text-primary)] font-semibold text-xs sm:text-base leading-snug">
                          {booking.dropAddress}
                        </p>
                      </div>
                    </div>

                    <div className="flex items-center gap-2 text-xs sm:text-sm text-[var(--text-secondary)] mt-2 font-medium">
                      <Clock size={14} className="opacity-70 shrink-0 text-[var(--text-secondary)]" />
                      <span>
                        {new Date(booking.createdAt).toLocaleString("en-IN", {
                          day: "2-digit",
                          month: "short",
                          year: "numeric",
                          hour: "2-digit",
                          minute: "2-digit",
                        })}
                      </span>
                    </div>
                  </div>

                  {/* Right Side */}
                  <div className="flex flex-col justify-between lg:items-end gap-4 sm:gap-6 w-full lg:w-auto pt-3 sm:pt-0 border-t sm:border-t-0 border-[var(--border-default)]">
                    <div className="text-left lg:text-right">
                      <p className="text-[10px] sm:text-xs tracking-wider text-[var(--text-secondary)] uppercase mb-0.5 sm:mb-1 font-bold">
                        Estimated Fare
                      </p>
                      <div className="flex items-center gap-1.5 sm:gap-2 text-2xl sm:text-3xl font-bold text-[var(--text-primary)] lg:justify-end">
                        <IndianRupee size={20} className="text-[var(--accent-ink)]" />
                        {booking.fare}
                      </div>
                    </div>

                    <div className="flex gap-3 w-full lg:w-auto">
                      <button
                        type="button"
                        onClick={() => respondToOffer(booking._id, "decline")}
                        disabled={action !== null || driverOfferExpired(booking)}
                        className="min-h-11 flex-1 lg:flex-none px-4 sm:px-6 py-2.5 rounded-[8px] border border-[var(--border-default)] bg-[var(--surface-subtle)] text-[var(--text-primary)] text-xs sm:text-sm font-semibold hover:bg-[#e4eeeb] dark:hover:bg-[#2b4160] transition-all duration-200 active:scale-[0.98] disabled:opacity-50 cursor-pointer"
                      >
                        {pendingLabel(booking._id, "decline") ? "Declining…" : "Decline"}
                      </button>

                      <button
                        type="button"
                        onClick={() => respondToOffer(booking._id, "accept")}
                        aria-label={pendingLabel(booking._id, "accept") ? "Accepting…" : "Accept ride"}
                        disabled={action !== null || driverOfferExpired(booking)}
                        className="min-h-11 flex-1 lg:flex-none px-5 sm:px-8 py-2.5 rounded-[8px] bg-[var(--action-bg)] hover:opacity-90 text-[var(--action-fg)] text-xs sm:text-sm font-semibold transition-all duration-200 active:scale-[0.98] disabled:opacity-50 flex items-center justify-center gap-2 cursor-pointer"
                      >
                        {pendingLabel(booking._id, "accept") ? <span role="status">Accepting…</span> : "Accept ride"}
                      </button>
                    </div>
                  </div>

                </div>
              </motion.div>
            ))}
          </div>
        )}

      </main>

      {/* ⚡ HIGH-PRIORITY 45-SECOND DISPATCH OVERLAY */}
      {activeDispatch && <AccessibleDialog labelledBy="driver-offer-title"
        onClose={() => {
          if (actionRef.current) return;
          dismissed.current.add(activeDispatch._id);
          setActiveDispatch(null);
        }}
        className="fixed inset-0 m-auto max-h-[calc(100dvh-2rem)] w-[calc(100%-1.5rem)] max-w-md overflow-y-auto rounded-[14px] border border-[var(--border-default)] bg-[var(--surface-raised)] p-4 text-[var(--text-primary)] backdrop:bg-black/70 sm:p-6">
              {/* Top Banner */}
              <div className="flex items-center justify-between mb-6 border-b border-[var(--border-default)] pb-4">
                <div className="flex items-center gap-2">
                  <span className="w-2.5 h-2.5 rounded-full bg-[var(--midnight)] dark:bg-[var(--accent-mint)] motion-safe:animate-ping" />
                  <h2 id="driver-offer-title" data-dialog-heading tabIndex={-1} className="text-base font-semibold">Incoming ride offer</h2>
                </div>
                {/* 45s Circular Countdown Ring */}
                <div className="relative w-12 h-12 flex items-center justify-center">
                  <svg className="w-12 h-12 -rotate-90">
                    <circle cx="24" cy="24" r="20" stroke="currentColor" strokeWidth="4" className="text-[#b8c7ca] dark:text-[#374d62]" fill="transparent" />
                    <circle
                      cx="24" cy="24" r="20" stroke="currentColor" strokeWidth="4"
                      className="text-[var(--accent-ink)] transition-all duration-1000"
                      fill="transparent"
                      strokeDasharray={125.6}
                      strokeDashoffset={125.6 * (1 - timeLeft / 45)}
                    />
                  </svg>
                  <span className="absolute font-bold text-sm text-[var(--text-primary)]">{timeLeft}s</span>
                </div>
              </div>

              {/* Fare Banner */}
              <div className="bg-[var(--background)] border border-[var(--border-default)] rounded-[12px] p-5 text-center mb-5">
                <p className="text-[var(--text-secondary)] text-[10px] font-bold mb-1">Estimated Fare</p>
                <div className="text-4xl font-bold text-[var(--text-primary)] flex items-center justify-center gap-1 font-sans">
                  <IndianRupee size={28} className="text-[var(--accent-ink)]" /> {activeDispatch.fare}
                </div>
              </div>

              {/* Pickup & Drop Details */}
              <div className="bg-[var(--background)] border border-[var(--border-default)] rounded-[12px] p-4 space-y-3 mb-6">
                <div className="flex items-start gap-3">
                  <div className="w-8 h-8 rounded-[6px] bg-[var(--surface-subtle)] flex items-center justify-center flex-shrink-0 mt-0.5 border border-[var(--border-default)]">
                    <MapPin size={16} className="text-[var(--accent-ink)]" />
                  </div>
                  <div>
                    <p className="text-[10px] font-bold text-[var(--accent-ink)] ">Pickup</p>
                    <p className="text-sm font-semibold text-[var(--text-primary)] leading-snug">{activeDispatch.pickupAddress}</p>
                  </div>
                </div>
                <div className="h-px bg-[#b8c7ca] dark:bg-[#374d62] ml-11" />
                <div className="flex items-start gap-3">
                  <div className="w-8 h-8 rounded-[6px] bg-[#992f22]/10 dark:bg-[#ffab9c]/20 flex items-center justify-center flex-shrink-0 mt-0.5 border border-[#992f22]/20 dark:border-[#ffab9c]/30">
                    <Navigation size={16} className="text-[#992f22] dark:text-[#ffab9c]" />
                  </div>
                  <div>
                    <p className="text-[10px] font-bold text-[#992f22] dark:text-[#ffab9c] ">Drop</p>
                    <p className="text-sm font-semibold text-[var(--text-primary)] leading-snug">{activeDispatch.dropAddress}</p>
                  </div>
                </div>
              </div>

              {h3Deadline !== null && timeLeft === 0 && !action && <div className="mb-3 text-sm">
                <p role="status">This offer has expired.</p>
                <button type="button" className="min-h-11 font-semibold underline" onClick={() => {
                  dismissed.current.add(activeDispatch._id);
                  setBookings((prev) => prev.filter((item) => item._id !== activeDispatch._id));
                  setActiveDispatch(null);
                }}>Dismiss expired offer</button>
              </div>}
              {actionError && <div className="mb-3 rounded-[8px] bg-[var(--surface-subtle)] p-3 text-sm">
                <p role="alert">{actionError}</p>
                <Link href="/partner/active-ride" className="inline-flex min-h-11 items-center font-semibold underline">Check active ride</Link>
                {timeLeft === 0 && <button type="button" onClick={() => {
                  dismissed.current.add(activeDispatch._id);
                  setBookings((prev) => prev.filter((item) => item._id !== activeDispatch._id));
                  setActiveDispatch(null);
                }} className="ml-3 min-h-11 font-semibold underline">Close offer</button>}
              </div>}
              {/* Action Buttons */}
              <div className="flex gap-3">
                <button
                  type="button"
                  onClick={() => respondToOffer(activeDispatch._id, "decline")}
                  disabled={action !== null || timeLeft === 0}
                  className="min-h-11 flex-1 py-3 bg-[var(--surface-subtle)] hover:bg-[#e4eeeb] dark:hover:bg-[#2b4160] border border-[var(--border-default)] text-[var(--text-primary)] rounded-[8px] text-sm font-bold transition active:scale-95 disabled:opacity-50 cursor-pointer"
                >
                  {pendingLabel(activeDispatch._id, "decline") ? "Declining…" : "Decline"}
                </button>
                <button
                  type="button"
                  onClick={() => respondToOffer(activeDispatch._id, "accept")}
                  aria-label={pendingLabel(activeDispatch._id, "accept") ? "Accepting…" : "Accept ride"}
                  disabled={action !== null || timeLeft === 0}
                  className="min-h-11 flex-1 py-3 bg-[var(--action-bg)] hover:opacity-90 text-[var(--action-fg)] rounded-[8px] text-sm font-bold transition active:scale-95 flex items-center justify-center gap-2 disabled:opacity-50 cursor-pointer"
                >
                  {pendingLabel(activeDispatch._id, "accept")
                    ? <span role="status">Accepting…</span>
                    : <><Zap size={16} aria-hidden="true" /> Accept ride</>}
                </button>
              </div>
      </AccessibleDialog>}
    </div>
  );
}