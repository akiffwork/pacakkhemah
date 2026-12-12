"use strict";
// functions/messages.ts
// Every vendor alert's wording lives here. Style: friendly Malaysian English,
// short, no emoji, one clear thing to do, a bit of encouragement where it fits.
// Pure functions only, so the wording can be checked without Firebase.
Object.defineProperty(exports, "__esModule", { value: true });
exports.MILESTONES = void 0;
exports.itemsShort = itemsShort;
exports.datesShort = datesShort;
exports.who = who;
exports.orderLabel = orderLabel;
exports.newBooking = newBooking;
exports.stockClash = stockClash;
exports.agreementSigned = agreementSigned;
exports.newReview = newReview;
exports.stillWaiting = stillWaiting;
exports.actionLine = actionLine;
exports.todaysActions = todaysActions;
exports.morningReminder = morningReminder;
exports.dayBeforeReminder = dayBeforeReminder;
const orderFlow_1 = require("./shared/orderFlow");
/** "Khemah 4P x1" or "Khemah 4P x1 + 2 more" */
function itemsShort(items) {
    const list = (items || []).filter(i => i && i.name);
    if (!list.length)
        return "camping gear";
    const first = `${list[0].name} x${list[0].qty || 1}`;
    return list.length > 1 ? `${first} + ${list.length - 1} more` : first;
}
/** "12-14 Dec", "12 Dec" or "30 Dec-2 Jan" */
function datesShort(d) {
    if (!(d === null || d === void 0 ? void 0 : d.start))
        return "";
    const s = (0, orderFlow_1.formatShortDate)(d.start);
    if (!d.end || d.end === d.start)
        return s;
    const e = (0, orderFlow_1.formatShortDate)(d.end);
    const [sd, sm] = s.split(" ");
    const [ed, em] = e.split(" ");
    return sm && sm === em ? `${sd}-${ed} ${em}` : `${s}-${e}`;
}
/** Customer's first name, or a fallback when the shop didn't know it yet. */
function who(name, fallback = "Customer") {
    const first = (name || "").trim().split(/\s+/)[0];
    return first || fallback;
}
/**
 * How an order is called in an alert. The name only exists once the customer
 * signs the agreement (customers don't sign in), so before that the booking is
 * named by its dates and first item: "13-14 Dec (Khemah 4P)".
 */
function orderLabel(o) {
    var _a, _b;
    if (o.agreementSigned && who(o.customerName, ""))
        return who(o.customerName);
    const dates = datesShort(o.bookingDates);
    const item = (_b = (_a = o.items) === null || _a === void 0 ? void 0 : _a[0]) === null || _b === void 0 ? void 0 : _b.name;
    if (dates && item)
        return `${dates} (${item})`;
    return dates || item || "A booking";
}
function rm(n) {
    return `RM ${Math.round(Number(n) || 0)}`;
}
// ── Instant alerts ──────────────────────────────────────────────────────────
function newBooking(o) {
    const dates = datesShort(o.bookingDates);
    return {
        title: "New booking request",
        body: `${itemsShort(o.items)}${dates ? ` for ${dates}` : ""} (${rm(o.totalAmount)}). Reply fast ya, customer is waiting on WhatsApp.`,
    };
}
function stockClash(conflicts, bookingDates) {
    const dates = datesShort(bookingDates);
    const more = conflicts.length > 1 ? ` (+${conflicts.length - 1} more item)` : "";
    return {
        title: "Booking clashes with your stock",
        body: `${conflicts[0]}${more}${dates ? ` for ${dates}` : ""}. Check the order and talk to the customer before you confirm.`,
    };
}
/** Bookings counted on the vendor that get a small celebration. */
exports.MILESTONES = [1, 5, 10, 25, 50, 100, 200, 500];
function agreementSigned(customerName, bookingDates, totalOrders) {
    const name = who(customerName);
    const dates = datesShort(bookingDates);
    if (totalOrders && exports.MILESTONES.includes(totalOrders)) {
        return totalOrders === 1
            ? { title: "Your first booking is signed", body: `${name} signed the agreement. First one done, many more to come. Steady!` }
            : { title: `${totalOrders} bookings signed`, body: `${name} just signed, that's booking number ${totalOrders} for you. Steady lah, keep it going!` };
    }
    return {
        title: "Agreement signed",
        body: `${name} already signed${dates ? ` for ${dates}` : ""}. One step closer to pickup.`,
    };
}
function newReview(customerName, rating) {
    const name = who(customerName);
    const r = Math.round(Number(rating) || 0);
    if (r >= 5)
        return { title: "New review: 5/5", body: `${name} gave you 5 stars. Customer happy, well done!` };
    if (r === 4)
        return { title: "New review: 4/5", body: `${name} gave you 4 stars. Good job, almost perfect.` };
    return {
        title: `New review: ${r}/5`,
        body: `${name} gave you ${r} star${r === 1 ? "" : "s"}. Don't worry, read it and see what can improve. Next trip sure better.`,
    };
}
// ── Reminders ───────────────────────────────────────────────────────────────
/** Booking(s) still not answered a while after they came in. */
function stillWaiting(orders) {
    if (orders.length === 1) {
        const o = orders[0];
        const dates = datesShort(o.bookingDates);
        return {
            title: "Customer still waiting",
            body: `Booking for ${itemsShort(o.items)}${dates ? ` on ${dates}` : ""} is not confirmed yet. Fast reply gets more bookings, confirm it now.`,
        };
    }
    return {
        title: `${orders.length} customers still waiting`,
        body: `${orders.length} bookings not confirmed yet. Fast reply gets more bookings, settle them now ya.`,
    };
}
/** One short line for an order in the morning reminder. */
function actionLine(o, a) {
    const name = orderLabel(o);
    const p = (0, orderFlow_1.getPayment)(o);
    switch (a.key) {
        case "resolve_conflict": return `${name}: stock clash, check before you confirm`;
        case "confirm": return `${name}: booking not confirmed yet`;
        case "request_payment": return `${name}: no payment yet`;
        case "send_agreement": return `${name}: agreement not signed yet`;
        case "request_balance": return `${name}: balance ${rm(p.balanceDue)} not paid yet`;
        case "mark_picked_up":
            return a.tag === "Pickup overdue" ? `${name}: pickup date passed, update the status` : `${name}: pickup today`;
        case "mark_returned":
            return a.tag === "Overdue" ? `${name}: return date passed, mark as returned` : `${name}: gear due back today`;
        case "settle_deposit": return `${name}: deposit ${rm(p.deposit)} still with you`;
        case "complete": return `${name}: all settled, mark as completed`;
        case "send_review": return `${name}: ask for a review`;
        default: return `${name}: ${a.reason}`;
    }
}
/** Orders that need the vendor today, most urgent first. */
function todaysActions(orders, now) {
    return orders
        .filter(o => !o.deleted)
        .map(order => ({ order, action: (0, orderFlow_1.getNextAction)(order, now) }))
        .filter(r => r.action.group === "action")
        .sort((x, y) => x.action.priority - y.action.priority);
}
/** Morning reminder. Null when there is nothing to do, so nothing is sent. */
function morningReminder(orders, now) {
    const rows = todaysActions(orders, now);
    if (!rows.length)
        return null;
    const n = rows.length;
    const lines = rows.slice(0, 2).map(r => actionLine(r.order, r.action));
    const more = n > 2 ? ` +${n - 2} more.` : "";
    const cheer = n === 1 ? "Quick one, settle it and enjoy your day."
        : n <= 3 ? "Settle them early, then can relax."
            : "One by one, you can do it.";
    return {
        title: n === 1 ? "1 thing to settle today" : `${n} things to settle today`,
        body: `${lines.join(". ")}.${more} ${cheer}`,
    };
}
/** What is still open on a booking that picks up tomorrow. */
function pickupNeeds(o) {
    if ((0, orderFlow_1.getStage)(o) === "new")
        return ["not confirmed yet"];
    return (0, orderFlow_1.pickupGaps)(o).map(g => g.label);
}
/**
 * Evening reminder the day before: pickups and returns tomorrow.
 * Null when nothing happens tomorrow, so nothing is sent.
 */
function dayBeforeReminder(orders, now) {
    const live = orders.filter(o => !o.deleted);
    const pickups = live.filter(o => {
        var _a;
        const st = (0, orderFlow_1.getStage)(o);
        return (st === "new" || st === "confirmed") && (0, orderFlow_1.daysUntil)((_a = o.bookingDates) === null || _a === void 0 ? void 0 : _a.start, now) === 1;
    });
    const returns = live.filter(o => {
        var _a;
        const st = (0, orderFlow_1.getStage)(o);
        // Same-day pickup and return tomorrow counts as a pickup
        return st === "picked_up" && (0, orderFlow_1.daysUntil)((_a = o.bookingDates) === null || _a === void 0 ? void 0 : _a.end, now) === 1;
    });
    if (!pickups.length && !returns.length)
        return null;
    const returnsLine = returns.length
        ? (returns.length === 1 ? `${orderLabel(returns[0])} returns gear tomorrow.` : `${returns.length} returns tomorrow.`)
        : "";
    if (!pickups.length) {
        return {
            title: returns.length === 1 ? "Return tomorrow" : `${returns.length} returns tomorrow`,
            body: `${returnsLine} Be ready to check the gear and settle the deposit.`,
        };
    }
    if (pickups.length === 1) {
        const o = pickups[0];
        const needs = pickupNeeds(o);
        const body = (0, orderFlow_1.getStage)(o) === "new"
            ? `${orderLabel(o)} picks up tomorrow but is not confirmed yet. Confirm with the customer tonight ya.`
            : needs.length
                ? `${orderLabel(o)} picks up tomorrow. Still pending: ${needs.join(", ")}. Settle it with the customer tonight ya.`
                : `${orderLabel(o)} picks up tomorrow. All paid and signed, just prepare the gear tonight.`;
        return { title: "Pickup tomorrow", body: returnsLine ? `${body} Also: ${returnsLine}` : body };
    }
    const pending = pickups.filter(o => pickupNeeds(o).length).length;
    const status = pending
        ? `${pending} still ${pending === 1 ? "has" : "have"} payment, agreement or confirmation pending. Settle tonight so tomorrow smooth.`
        : "All paid and signed. Prepare the gear tonight, tomorrow sure smooth.";
    return {
        title: `${pickups.length} pickups tomorrow`,
        body: `${orderLabel(pickups[0])} and ${pickups.length - 1} more. ${status}${returnsLine ? ` Also: ${returnsLine}` : ""}`,
    };
}
//# sourceMappingURL=messages.js.map