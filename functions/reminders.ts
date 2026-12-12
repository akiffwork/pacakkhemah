// functions/reminders.ts
// Scheduled vendor reminders, so orders don't sit forgotten:
//  - Every hour (9 am-10 pm): a booking still not confirmed 2 hours after it
//    came in gets one "customer still waiting" nudge.
//  - Every morning at 8.30 am: one reminder listing what needs doing today,
//    using the same next-action logic as the Orders tab. Nothing is sent on a
//    day with nothing to do.
//  - Every evening at 8 pm: pickups and returns happening tomorrow, with what
//    is still pending (payment, agreement, confirmation).
// Times are Malaysia time (index.ts sets TZ for the whole functions process).

import { onSchedule } from "firebase-functions/v2/scheduler";
import { getFirestore, Timestamp, FieldValue } from "firebase-admin/firestore";
import { notifyVendor } from "./push";
import { stillWaiting, morningReminder, dayBeforeReminder, todaysActions } from "./messages";
import { toMillis, type Order } from "./shared/orderFlow";

const TZ = "Asia/Kuala_Lumpur";
const HOUR = 3_600_000;
const MOCKUP_VENDOR_ID = "UHdf5wMhsPbwi7qFGPSloXGdbu53";

/** Wait this long after a booking comes in before nudging. */
export const NUDGE_AFTER_MS = 2 * HOUR;
/** Older unconfirmed bookings are left to the morning reminder. */
const NUDGE_UNTIL_MS = 48 * HOUR;
/** Completed orders stay in the morning reminder this long (review link). */
const REVIEW_DAYS = 14;

function localDay(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function byVendor(orders: Order[]): Map<string, Order[]> {
  const map = new Map<string, Order[]>();
  for (const o of orders) {
    if (!o.vendorId || o.vendorId === MOCKUP_VENDOR_ID || o.deleted) continue;
    const list = map.get(o.vendorId) || [];
    list.push(o);
    map.set(o.vendorId, list);
  }
  return map;
}

/** Unconfirmed bookings due a nudge right now. */
export function dueForNudge(orders: (Order & { nudgedAt?: unknown })[], now: Date): Order[] {
  return orders.filter(o => {
    if (o.deleted || o.nudgedAt) return false;
    if (o.status !== "pending" && o.status !== "conflict") return false;
    const age = now.getTime() - toMillis(o.createdAt);
    return toMillis(o.createdAt) > 0 && age >= NUDGE_AFTER_MS && age < NUDGE_UNTIL_MS;
  });
}

export const nudgeUnconfirmedBookings = onSchedule(
  { schedule: "0 9-22 * * *", timeZone: TZ, retryCount: 0 },
  async () => {
    const db = getFirestore();
    const now = new Date();
    const snap = await db.collection("orders").where("status", "in", ["pending", "conflict"]).get();
    const orders = snap.docs.map(d => ({ id: d.id, ...d.data() }) as Order & { nudgedAt?: unknown });

    for (const [vendorId, list] of byVendor(dueForNudge(orders, now))) {
      try {
        const msg = stillWaiting(list);
        await notifyVendor(vendorId, { type: "reminder", ...msg, url: "/store?tab=orders", refId: "waiting" });
        // Nudge once per booking, sent or not (no token = vendor has alerts off)
        const batch = db.batch();
        list.forEach(o => batch.update(db.doc(`orders/${o.id}`), { nudgedAt: FieldValue.serverTimestamp() }));
        await batch.commit();
      } catch (e) {
        console.error(`Nudge failed for vendor ${vendorId}:`, e);
      }
    }
  }
);

export const morningVendorReminder = onSchedule(
  { schedule: "30 8 * * *", timeZone: TZ, retryCount: 1 },
  async () => {
    const db = getFirestore();
    const now = new Date();
    const today = localDay(now);

    const [open, done] = await Promise.all([
      db.collection("orders").where("status", "in", ["pending", "conflict", "confirmed"]).get(),
      db.collection("orders").where("completedAt", ">=", Timestamp.fromMillis(now.getTime() - REVIEW_DAYS * 24 * HOUR)).get(),
    ]);
    const seen = new Set<string>();
    const orders: Order[] = [];
    for (const d of open.docs) {
      seen.add(d.id);
      orders.push({ id: d.id, ...d.data() } as Order);
    }
    for (const d of done.docs) {
      const o = { id: d.id, ...d.data() } as Order;
      if (!seen.has(d.id) && o.status === "completed") orders.push(o);
    }

    for (const [vendorId, list] of byVendor(orders)) {
      try {
        const msg = morningReminder(list, now);
        if (!msg) continue;
        const vendorRef = db.doc(`vendors/${vendorId}`);
        // A retry must not send the same morning reminder twice
        const sentOn = (await vendorRef.get()).data()?.reminders?.morningOn;
        if (sentOn === today) continue;
        await notifyVendor(vendorId, { type: "reminder", ...msg, url: "/store?tab=orders", refId: "today" });
        await vendorRef.set({ reminders: { morningOn: today } }, { merge: true });
        // Bookings already listed this morning don't also get the hourly nudge
        const pending = todaysActions(list, now).filter(r => r.order.status === "pending" || r.order.status === "conflict");
        if (pending.length) {
          const batch = db.batch();
          pending.forEach(r => batch.update(db.doc(`orders/${r.order.id}`), { nudgedAt: FieldValue.serverTimestamp() }));
          await batch.commit();
        }
      } catch (e) {
        console.error(`Morning reminder failed for vendor ${vendorId}:`, e);
      }
    }
  }
);

export const dayBeforeVendorReminder = onSchedule(
  { schedule: "0 20 * * *", timeZone: TZ, retryCount: 1 },
  async () => {
    const db = getFirestore();
    const now = new Date();
    const today = localDay(now);
    const snap = await db.collection("orders").where("status", "in", ["pending", "conflict", "confirmed"]).get();
    const orders = snap.docs.map(d => ({ id: d.id, ...d.data() }) as Order);

    for (const [vendorId, list] of byVendor(orders)) {
      try {
        const msg = dayBeforeReminder(list, now);
        if (!msg) continue;
        const vendorRef = db.doc(`vendors/${vendorId}`);
        // A retry must not send the same evening reminder twice
        if ((await vendorRef.get()).data()?.reminders?.eveningOn === today) continue;
        await notifyVendor(vendorId, { type: "reminder", ...msg, url: "/store?tab=orders", refId: "tomorrow" });
        await vendorRef.set({ reminders: { eveningOn: today } }, { merge: true });
      } catch (e) {
        console.error(`Day-before reminder failed for vendor ${vendorId}:`, e);
      }
    }
  }
);
