"use strict";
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
Object.defineProperty(exports, "__esModule", { value: true });
exports.dayBeforeVendorReminder = exports.morningVendorReminder = exports.nudgeUnconfirmedBookings = exports.NUDGE_AFTER_MS = void 0;
exports.dueForNudge = dueForNudge;
const scheduler_1 = require("firebase-functions/v2/scheduler");
const firestore_1 = require("firebase-admin/firestore");
const push_1 = require("./push");
const messages_1 = require("./messages");
const orderFlow_1 = require("./shared/orderFlow");
const TZ = "Asia/Kuala_Lumpur";
const HOUR = 3600000;
const MOCKUP_VENDOR_ID = "UHdf5wMhsPbwi7qFGPSloXGdbu53";
/** Wait this long after a booking comes in before nudging. */
exports.NUDGE_AFTER_MS = 2 * HOUR;
/** Older unconfirmed bookings are left to the morning reminder. */
const NUDGE_UNTIL_MS = 48 * HOUR;
/** Completed orders stay in the morning reminder this long (review link). */
const REVIEW_DAYS = 14;
function localDay(d) {
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}
function byVendor(orders) {
    const map = new Map();
    for (const o of orders) {
        if (!o.vendorId || o.vendorId === MOCKUP_VENDOR_ID || o.deleted)
            continue;
        const list = map.get(o.vendorId) || [];
        list.push(o);
        map.set(o.vendorId, list);
    }
    return map;
}
/** Unconfirmed bookings due a nudge right now. */
function dueForNudge(orders, now) {
    return orders.filter(o => {
        if (o.deleted || o.nudgedAt)
            return false;
        if (o.status !== "pending" && o.status !== "conflict")
            return false;
        const age = now.getTime() - (0, orderFlow_1.toMillis)(o.createdAt);
        return (0, orderFlow_1.toMillis)(o.createdAt) > 0 && age >= exports.NUDGE_AFTER_MS && age < NUDGE_UNTIL_MS;
    });
}
exports.nudgeUnconfirmedBookings = (0, scheduler_1.onSchedule)({ schedule: "0 9-22 * * *", timeZone: TZ, retryCount: 0 }, async () => {
    const db = (0, firestore_1.getFirestore)();
    const now = new Date();
    const snap = await db.collection("orders").where("status", "in", ["pending", "conflict"]).get();
    const orders = snap.docs.map(d => (Object.assign({ id: d.id }, d.data())));
    for (const [vendorId, list] of byVendor(dueForNudge(orders, now))) {
        try {
            const msg = (0, messages_1.stillWaiting)(list);
            await (0, push_1.notifyVendor)(vendorId, Object.assign(Object.assign({ type: "reminder" }, msg), { url: "/store?tab=orders", refId: "waiting" }));
            // Nudge once per booking, sent or not (no token = vendor has alerts off)
            const batch = db.batch();
            list.forEach(o => batch.update(db.doc(`orders/${o.id}`), { nudgedAt: firestore_1.FieldValue.serverTimestamp() }));
            await batch.commit();
        }
        catch (e) {
            console.error(`Nudge failed for vendor ${vendorId}:`, e);
        }
    }
});
exports.morningVendorReminder = (0, scheduler_1.onSchedule)({ schedule: "30 8 * * *", timeZone: TZ, retryCount: 1 }, async () => {
    var _a, _b;
    const db = (0, firestore_1.getFirestore)();
    const now = new Date();
    const today = localDay(now);
    const [open, done] = await Promise.all([
        db.collection("orders").where("status", "in", ["pending", "conflict", "confirmed"]).get(),
        db.collection("orders").where("completedAt", ">=", firestore_1.Timestamp.fromMillis(now.getTime() - REVIEW_DAYS * 24 * HOUR)).get(),
    ]);
    const seen = new Set();
    const orders = [];
    for (const d of open.docs) {
        seen.add(d.id);
        orders.push(Object.assign({ id: d.id }, d.data()));
    }
    for (const d of done.docs) {
        const o = Object.assign({ id: d.id }, d.data());
        if (!seen.has(d.id) && o.status === "completed")
            orders.push(o);
    }
    for (const [vendorId, list] of byVendor(orders)) {
        try {
            const msg = (0, messages_1.morningReminder)(list, now);
            if (!msg)
                continue;
            const vendorRef = db.doc(`vendors/${vendorId}`);
            // A retry must not send the same morning reminder twice
            const sentOn = (_b = (_a = (await vendorRef.get()).data()) === null || _a === void 0 ? void 0 : _a.reminders) === null || _b === void 0 ? void 0 : _b.morningOn;
            if (sentOn === today)
                continue;
            await (0, push_1.notifyVendor)(vendorId, Object.assign(Object.assign({ type: "reminder" }, msg), { url: "/store?tab=orders", refId: "today" }));
            await vendorRef.set({ reminders: { morningOn: today } }, { merge: true });
            // Bookings already listed this morning don't also get the hourly nudge
            const pending = (0, messages_1.todaysActions)(list, now).filter(r => r.order.status === "pending" || r.order.status === "conflict");
            if (pending.length) {
                const batch = db.batch();
                pending.forEach(r => batch.update(db.doc(`orders/${r.order.id}`), { nudgedAt: firestore_1.FieldValue.serverTimestamp() }));
                await batch.commit();
            }
        }
        catch (e) {
            console.error(`Morning reminder failed for vendor ${vendorId}:`, e);
        }
    }
});
exports.dayBeforeVendorReminder = (0, scheduler_1.onSchedule)({ schedule: "0 20 * * *", timeZone: TZ, retryCount: 1 }, async () => {
    var _a, _b;
    const db = (0, firestore_1.getFirestore)();
    const now = new Date();
    const today = localDay(now);
    const snap = await db.collection("orders").where("status", "in", ["pending", "conflict", "confirmed"]).get();
    const orders = snap.docs.map(d => (Object.assign({ id: d.id }, d.data())));
    for (const [vendorId, list] of byVendor(orders)) {
        try {
            const msg = (0, messages_1.dayBeforeReminder)(list, now);
            if (!msg)
                continue;
            const vendorRef = db.doc(`vendors/${vendorId}`);
            // A retry must not send the same evening reminder twice
            if (((_b = (_a = (await vendorRef.get()).data()) === null || _a === void 0 ? void 0 : _a.reminders) === null || _b === void 0 ? void 0 : _b.eveningOn) === today)
                continue;
            await (0, push_1.notifyVendor)(vendorId, Object.assign(Object.assign({ type: "reminder" }, msg), { url: "/store?tab=orders", refId: "tomorrow" }));
            await vendorRef.set({ reminders: { eveningOn: today } }, { merge: true });
        }
        catch (e) {
            console.error(`Day-before reminder failed for vendor ${vendorId}:`, e);
        }
    }
});
//# sourceMappingURL=reminders.js.map