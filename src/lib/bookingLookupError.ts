// What to tell a customer when the "my bookings" search fails.
//
// Before this, a failed search looked the same as "no bookings found", so a
// customer whose browser check failed (App Check / reCAPTCHA) was told they
// had no bookings. Each kind of failure now gets its own message and a way
// to try again. The function itself is unchanged.

export type LookupFailure = "check" | "offline" | "number" | "other";

/** Sorts an error from httpsCallable into one of four kinds. */
export function lookupFailureKind(err: unknown, online = typeof navigator === "undefined" ? true : navigator.onLine): LookupFailure {
  if (!online) return "offline";
  const raw = String((err as { code?: unknown })?.code || "");
  const code = raw.replace(/^functions\//, "");
  // App Check token missing or rejected: the callable answers "unauthenticated"
  // (or "permission-denied"); the browser's own check can fail with an
  // appCheck/* code before the call is sent.
  if (code === "unauthenticated" || code === "permission-denied" || raw.startsWith("appCheck/")) return "check";
  if (code === "invalid-argument") return "number";
  if (code === "unavailable" || code === "deadline-exceeded") return "offline";
  return "other";
}

type Copy = { title: string; body: string; tip?: string; retry: string };

const EN: Record<LookupFailure, Copy> = {
  check: {
    title: "We couldn't check your bookings",
    body: "Your browser didn't pass our quick security check. Refresh the page and try again.",
    tip: "Still not working? Turn off any ad blocker or VPN for this site, or try another browser.",
    retry: "Try again",
  },
  offline: {
    title: "Can't reach Pacak Khemah",
    body: "Check your internet connection and try again.",
    retry: "Try again",
  },
  number: {
    title: "That number doesn't look right",
    body: "Enter the WhatsApp number you used to book, for example 012-345 6789.",
    retry: "Try again",
  },
  other: {
    title: "Something went wrong",
    body: "We couldn't load your bookings just now. Please try again in a moment.",
    retry: "Try again",
  },
};

const MS: Record<LookupFailure, Copy> = {
  check: {
    title: "Tak dapat semak tempahan",
    body: "Pelayar anda tak lepas semakan keselamatan kami. Muat semula halaman dan cuba lagi.",
    tip: "Masih gagal? Matikan ad blocker atau VPN untuk laman ini, atau cuba pelayar lain.",
    retry: "Cuba lagi",
  },
  offline: {
    title: "Tak dapat sambung ke Pacak Khemah",
    body: "Semak sambungan internet anda dan cuba lagi.",
    retry: "Cuba lagi",
  },
  number: {
    title: "Nombor tak sah",
    body: "Masukkan nombor WhatsApp yang anda guna untuk booking, contohnya 012-345 6789.",
    retry: "Cuba lagi",
  },
  other: {
    title: "Ada masalah",
    body: "Tempahan anda tak dapat dimuatkan sekarang. Cuba lagi sebentar.",
    retry: "Cuba lagi",
  },
};

export function lookupFailureCopy(kind: LookupFailure, lang: "en" | "ms" = "en"): Copy {
  return (lang === "ms" ? MS : EN)[kind];
}
