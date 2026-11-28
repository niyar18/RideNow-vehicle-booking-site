import { io, Socket } from "socket.io-client";

let socket: Socket | null = null;
let savedAuthData: { userId?: string; token?: string; trackingToken?: string } = {};
const activeBookingRooms = new Map<string, string | undefined>(); // bookingId -> optional trackingToken
let listenersAttached = false;
let tokenRequest: { controller: AbortController; promise: Promise<string | null> } | null = null;
let tokenExpiresAt = 0;

/**
 * Fetches an authenticated, HMAC-signed socket token from the Next.js API.
 */
export async function fetchSocketToken(): Promise<string | null> {
  if (typeof window === "undefined") return null;
  if (savedAuthData.token && (!tokenExpiresAt || tokenExpiresAt > Date.now() + 30_000)) {
    return savedAuthData.token;
  }
  if (tokenRequest) return tokenRequest.promise;

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 8_000);
  const promise = (async () => {
    try {
      const res = await fetch("/api/socket/token", {
        cache: "no-store",
        signal: controller.signal,
      });
      if (!res.ok) return null;
      const data = await res.json();
      if (controller.signal.aborted || !data?.success || typeof data.token !== "string") return null;

      savedAuthData.token = data.token;
      tokenExpiresAt = typeof data.expiresAt === "number" ? data.expiresAt : 0;
      savedAuthData.userId = data.userId;
      if (socket && socket.connected) socket.emit("authenticate", { token: data.token });
      return data.token;
    } catch (err) {
      if (!controller.signal.aborted) console.warn("[SocketClient] Failed to fetch socket token:", err);
      return null;
    }
  })();
  tokenRequest = { controller, promise };

  try {
    return await promise;
  } finally {
    clearTimeout(timeout);
    if (tokenRequest?.controller === controller) tokenRequest = null;
  }
}

export const getSocket = (authData?: { userId?: string; token?: string; trackingToken?: string }): Socket => {
  if (authData?.userId || authData?.token || authData?.trackingToken) {
    savedAuthData = { ...savedAuthData, ...authData };
  }

  if (!socket) {
    const url = (
      process.env.NEXT_PUBLIC_SOCKET_SERVER ||
      process.env.NEXT_PUBLIC_SOCKET_SERVER_URL ||
      "http://localhost:5000"
    ).replace(/\/$/, "");

    socket = io(url, {
      transports: ["websocket", "polling"],
      reconnection: true,
      reconnectionAttempts: Infinity, // Continually reconnect during cellular dead zones
      reconnectionDelay: 1000,
      reconnectionDelayMax: 5000,
      randomizationFactor: 0.5,
      timeout: 10000,
      autoConnect: true,
      auth: (cb) => {
        // Return latest saved authentication credentials
        cb(savedAuthData);
      },
    });

    // Auto-rejoin rooms and re-assert identity whenever connection is established or restored
    const reassertSubscriptions = () => {
      const currentSocket = socket;
      if (!currentSocket || !currentSocket.connected) return;

      const emitRoomJoins = (tokenToUse?: string) => {
        activeBookingRooms.forEach((trackingToken, bookingId) => {
          currentSocket.emit("join-booking", {
            bookingId,
            trackingToken,
            token: tokenToUse || savedAuthData.token,
          });
        });
      };

      if (savedAuthData.token) {
        // Authenticate with server acknowledgment, then confirm room joins
        currentSocket.emit("authenticate", { token: savedAuthData.token }, () => {
          emitRoomJoins(savedAuthData.token);
        });
        // Also emit immediately with token in payload for fast-path joining
        emitRoomJoins(savedAuthData.token);
      } else if (savedAuthData.userId) {
        fetchSocketToken().then((token) => {
          if (token && currentSocket.connected) {
            currentSocket.emit("authenticate", { token }, () => {
              emitRoomJoins(token);
            });
            emitRoomJoins(token);
          } else {
            emitRoomJoins();
          }
        });
      } else {
        emitRoomJoins();
      }
    };

    socket.on("connect", reassertSubscriptions);
    socket.io.on("reconnect", reassertSubscriptions);
  } else if (authData?.token || authData?.userId) {
    if (socket.connected) {
      if (authData.token) {
        socket.emit("authenticate", { token: authData.token });
      }
    }
  }

  // If we have userId but missing token, fetch token in background
  if (savedAuthData.userId && !savedAuthData.token && typeof window !== "undefined") {
    fetchSocketToken();
  }

  // Network and visibility change listeners: immediately re-connect on mobile network recovery
  if (typeof window !== "undefined" && !listenersAttached) {
    listenersAttached = true;
    window.addEventListener("online", () => {
      if (socket && !socket.connected) {
        socket.connect();
      }
    });

    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible" && socket && !socket.connected) {
        socket.connect();
      }
    });
  }

  return socket;
};

/**
 * Subscribes to a booking room with persistent auto-rejoin on reconnect.
 * Supports public read-only tracking via optional trackingToken.
 */
export const joinBookingRoom = (bookingId: string, trackingToken?: string) => {
  if (!bookingId) return;
  activeBookingRooms.set(bookingId, trackingToken);
  const s = getSocket();
  if (s && s.connected) {
    s.emit("join-booking", {
      bookingId,
      trackingToken,
      token: savedAuthData.token,
    });
  }
};

/**
 * Unsubscribes from a booking room when leaving the view.
 */
export const leaveBookingRoom = (bookingId: string) => {
  if (!bookingId) return;
  activeBookingRooms.delete(bookingId);
  const s = socket;
  if (s && s.connected) {
    s.emit("leave-booking", bookingId);
  }
};

/**
 * Resets socket authentication and cleanly disconnects upon user sign-out.
 */
export const resetSocketAuth = () => {
  tokenRequest?.controller.abort();
  tokenRequest = null;
  savedAuthData = {};
  tokenExpiresAt = 0;
  activeBookingRooms.clear();
  if (socket) {
    socket.disconnect();
    socket = null;
    listenersAttached = false;
  }
};

/**
 * Private ride tracking can suspend frequent HTTP polling only after the
 * gateway confirms admission to this specific participant room.
 * The legacy subscriptions used by other pages are unchanged.
 */
export function watchRiderBookingRoom(s: Socket, bookingId: string, onReady: (ready: boolean) => void) {
  let disposed = false;
  let attempt = 0;
  let retry: ReturnType<typeof setTimeout> | undefined;

  const unavailable = () => {
    attempt++;
    clearTimeout(retry);
    onReady(false);
  };

  async function join() {
    if (disposed || !s.connected) return;
    const version = ++attempt;
    const scheduleRetry = () => {
      if (disposed || version !== attempt || !s.connected) return;
      onReady(false);
      retry = setTimeout(join, 8_000 + Math.random() * 6_000);
    };
    const token = await fetchSocketToken();
    if (disposed || version !== attempt || !s.connected) return;
    if (!token) {
      scheduleRetry();
      return;
    }

    s.timeout(5_000).emit("join-booking", { bookingId, token }, (err: Error | null, ack?: {
      success?: boolean;
      room?: string;
      isObserver?: boolean;
    }) => {
      if (disposed || version !== attempt || !s.connected) return;
      if (err || !ack?.success || ack.isObserver || ack.room !== `booking-${bookingId}`) {
        scheduleRetry();
        return;
      }
      onReady(true);
    });
  }

  s.on("connect", join);
  s.on("disconnect", unavailable);
  s.on("connect_error", unavailable);
  void join();

  return () => {
    disposed = true;
    clearTimeout(retry);
    s.off("connect", join);
    s.off("disconnect", unavailable);
    s.off("connect_error", unavailable);
    if (s.connected) s.emit("leave-booking", bookingId);
  };
}
