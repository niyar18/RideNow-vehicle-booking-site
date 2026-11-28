import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startRideTrackingRefresh } from "@/lib/rideTrackingRefresh";

describe("rider tracking request scheduling", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("reconciles just after room acknowledgment and does not keep a 3-second poll", async () => {
    const fetch = vi.fn(async () => true);
    const sync = startRideTrackingRefresh({ refresh: fetch, random: () => 0.5 });
    sync.setRoomReady(true);
    await vi.advanceTimersByTimeAsync(700);
    expect(fetch).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(29_999);
    expect(fetch).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetch).toHaveBeenCalledTimes(2);
    sync.stop();
  });

  it("uses HTTP without acknowledgment and backs off on server failure", async () => {
    const fetch = vi.fn<() => Promise<boolean>>().mockResolvedValue(false);
    const sync = startRideTrackingRefresh({ refresh: fetch, random: () => 0.5 });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(fetch).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(9_999);
    expect(fetch).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetch).toHaveBeenCalledTimes(2);
    sync.stop();
  });

  it("reconciles promptly on disconnect and rejoin, then slows down", async () => {
    const fetch = vi.fn(async () => true);
    const sync = startRideTrackingRefresh({ refresh: fetch, random: () => 0.5 });
    sync.setRoomReady(true);
    await vi.advanceTimersByTimeAsync(700);
    sync.setRoomReady(false);
    await vi.advanceTimersByTimeAsync(5_700);
    expect(fetch).toHaveBeenCalledTimes(3);
    sync.setRoomReady(true);
    await vi.advanceTimersByTimeAsync(700);
    expect(fetch).toHaveBeenCalledTimes(4);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(fetch).toHaveBeenCalledTimes(4);
    sync.stop();
  });

  it("pauses while hidden and coalesces work on resume", async () => {
    const fetch = vi.fn(async () => true);
    const sync = startRideTrackingRefresh({ refresh: fetch, random: () => 0.5, visible: false });
    sync.setRoomReady(true);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(fetch).not.toHaveBeenCalled();
    sync.setVisible(true);
    sync.refreshSoon();
    sync.refreshSoon();
    await vi.advanceTimersByTimeAsync(700);
    expect(fetch).toHaveBeenCalledTimes(1);
    sync.stop();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("never overlaps recovery requests and cancels the active request on cleanup", async () => {
    const fetch = vi.fn((signal: AbortSignal) => new Promise<boolean>((resolve) => {
      signal.addEventListener("abort", () => resolve(false), { once: true });
    }));
    const sync = startRideTrackingRefresh({ refresh: fetch, random: () => 0 });
    await vi.advanceTimersByTimeAsync(4_000);
    sync.setRoomReady(true);
    sync.refreshSoon();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(fetch).toHaveBeenCalledTimes(1);
    const [signal] = fetch.mock.calls[0];
    sync.stop();
    expect(signal.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});
