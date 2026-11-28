type RefreshOptions = {
  refresh: (signal: AbortSignal) => Promise<boolean>;
  random?: () => number;
  visible?: boolean;
};

/**
 * Acknowledged room membership, not transport connection, is the live signal.
 * A slow snapshot repairs missed non-replayed pushes; an unjoined client
 * recovers by HTTP. Jitter prevents clients polling in lockstep on outages.
 */
export function startRideTrackingRefresh({ refresh, random = Math.random, visible = true }: RefreshOptions) {
  let ready = false;
  let stopped = false;
  let failures = 0;
  let urgent = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let request: AbortController | undefined;

  function schedule() {
    clearTimeout(timer);
    if (stopped || !visible || request) return;
    const delay = urgent ? 200 + random() * 1_000
      : ready && failures === 0 ? 25_000 + random() * 10_000
      : Math.min(30_000, (4_000 + random() * 2_000) * 2 ** Math.min(failures, 3));
    timer = setTimeout(async () => {
      const controller = new AbortController();
      request = controller;
      urgent = false;
      // A stalled HTTP request must not prevent future recovery.
      const timeout = setTimeout(() => controller.abort(), 8_000);
      try {
        failures = (await refresh(controller.signal)) ? 0 : failures + 1;
      } catch {
        failures++;
      } finally {
        clearTimeout(timeout);
        request = undefined;
        schedule();
      }
    }, delay);
  }

  function refreshSoon() {
    urgent = true;
    schedule();
  }

  schedule();
  return {
    refreshSoon,
    setRoomReady(value: boolean) {
      if (value === ready) return;
      ready = value;
      // Catch the gap both when the connection drops and after a verified rejoin.
      refreshSoon();
    },
    setVisible(value: boolean) {
      if (value === visible) return;
      visible = value;
      if (visible) refreshSoon();
      else schedule();
    },
    stop() {
      stopped = true;
      clearTimeout(timer);
      request?.abort();
    },
  };
}
