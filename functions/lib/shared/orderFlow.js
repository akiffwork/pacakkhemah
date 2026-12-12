"use strict";
// src/lib/orderFlow.ts
// Pure order-pipeline logic for the vendor Orders tab.
// One pipeline (New → Confirmed → Picked up → Returned → Completed) with a
// separate payment track (deposit in, rental in, deposit out). Every order has
// exactly one next action, derived from its fields and booking dates.
//
// Order `status` values are unchanged (pending | confirmed | completed |
// cancelled | conflict) so other screens, Cloud Functions and security rules
// keep working. Picked up / returned are timestamps on a confirmed order.
Object.defineProperty(exports, "__esModule", { value: true });
exports.KEEP_REASONS = exports.CANCEL_REASONS = exports.SKIP_REASONS = exports.STAGES = void 0;
exports.toMillis = toMillis;
exports.daysUntil = daysUntil;
exports.formatShortDate = formatShortDate;
exports.formatDateRange = formatDateRange;
exports.getStage = getStage;
exports.stageIndex = stageIndex;
exports.getPayment = getPayment;
exports.legacyPaymentStatus = legacyPaymentStatus;
exports.paymentPatch = paymentPatch;
exports.agreementOk = agreementOk;
exports.pickupGaps = pickupGaps;
exports.canComplete = canComplete;
exports.getNextAction = getNextAction;
exports.summarize = summarize;
exports.sortForGroup = sortForGroup;
exports.itemLineTotal = itemLineTotal;
exports.priceBreakdown = priceBreakdown;
exports.STAGES = [
    { key: "new", label: "New" },
    { key: "confirmed", label: "Confirmed" },
    { key: "picked_up", label: "Picked up" },
    { key: "returned", label: "Returned" },
    { key: "completed", label: "Completed" },
];
const DAY = 86400000;
/** Milliseconds from a Firestore Timestamp, Date, ISO string or number. 0 if empty. */
function toMillis(ts) {
    if (!ts)
        return 0;
    if (typeof ts === "number")
        return ts;
    if (typeof ts === "string") {
        const n = Date.parse(ts);
        return Number.isNaN(n) ? 0 : n;
    }
    if (ts instanceof Date)
        return ts.getTime();
    if (typeof ts.toMillis === "function")
        return ts.toMillis();
    if (typeof ts.toDate === "function")
        return ts.toDate().getTime();
    if (typeof ts.seconds === "number")
        return ts.seconds * 1000;
    return 0;
}
/** Whole days from today to a "YYYY-MM-DD" date: 0 today, 1 tomorrow, -1 yesterday. */
function daysUntil(dateStr, now = new Date()) {
    if (!dateStr)
        return 0;
    const [y, m, d] = dateStr.split("-").map(Number);
    if (!y || !m || !d)
        return 0;
    const target = new Date(y, m - 1, d).getTime();
    const today = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    return Math.round((target - today) / DAY);
}
function formatShortDate(dateStr) {
    if (!dateStr)
        return "-";
    const [y, m, d] = dateStr.split("-").map(Number);
    if (!y || !m || !d)
        return dateStr;
    return new Date(y, m - 1, d).toLocaleDateString("en-MY", { day: "numeric", month: "short" });
}
function formatDateRange(dates) {
    if (!dates)
        return "-";
    return `${formatShortDate(dates.start)} – ${formatShortDate(dates.end)}`;
}
function getStage(o) {
    if (o.status === "cancelled")
        return "cancelled";
    if (o.status === "completed")
        return "completed";
    if (o.status === "confirmed") {
        if (o.returnedAt)
            return "returned";
        if (o.pickedUpAt)
            return "picked_up";
        return "confirmed";
    }
    return "new";
}
/** Index of the stage in the 5-step strip (cancelled orders show how far they got as "new"). */
function stageIndex(o) {
    const s = getStage(o);
    const i = exports.STAGES.findIndex(x => x.key === s);
    return i < 0 ? 0 : i;
}
function getPayment(o) {
    var _a;
    const total = o.manualPrice || o.totalAmount || 0;
    const deposit = Math.max(0, o.depositAmount || 0);
    const rental = Math.max(0, (_a = o.rentalAmount) !== null && _a !== void 0 ? _a : (total - deposit));
    let depositReceived;
    let rentalReceived;
    let depositOutcome;
    if (o.paymentV2) {
        depositReceived = deposit > 0 && !!o.depositReceivedAt;
        rentalReceived = !!o.rentalReceivedAt;
        depositOutcome = o.depositOutcome || null;
    }
    else {
        // Orders last touched by the old single "payment status" control.
        const ps = o.paymentStatus || "unpaid";
        depositReceived = deposit > 0 && ps !== "unpaid";
        rentalReceived = ps === "full_paid" || ps === "refunded" || ps === "deposit_burnt";
        depositOutcome = ps === "refunded" ? "refunded" : ps === "deposit_burnt" ? "kept" : null;
    }
    if (deposit === 0 || !depositReceived)
        depositOutcome = null;
    let depositKept = 0;
    if (depositOutcome === "kept")
        depositKept = deposit;
    else if (depositOutcome === "partial")
        depositKept = Math.min(deposit, Math.max(0, o.depositKeptAmount || 0));
    const depositRefunded = depositOutcome ? deposit - depositKept : 0;
    const balanceDue = (rentalReceived ? 0 : rental) + (deposit > 0 && !depositReceived ? deposit : 0);
    return {
        total, deposit, rental, depositReceived, rentalReceived, depositOutcome,
        depositKept, depositRefunded,
        depositHeld: depositReceived && !depositOutcome,
        balanceDue,
        nothingReceived: !depositReceived && !rentalReceived,
        fullyReceived: rentalReceived && (deposit === 0 || depositReceived),
    };
}
/** Old single-field status, kept in sync so invoices, analytics and admin screens stay correct. */
function legacyPaymentStatus(p) {
    if (p.depositOutcome === "kept")
        return "deposit_burnt";
    if (p.depositOutcome === "refunded" || p.depositOutcome === "partial")
        return "refunded";
    if (p.rentalReceived && (p.deposit === 0 || p.depositReceived))
        return "full_paid";
    if (p.depositReceived || p.rentalReceived)
        return "deposit_paid";
    return "unpaid";
}
/**
 * Fields to write for a payment change. `stamp` is the value used for "now"
 * (serverTimestamp() in the app, anything truthy in tests). Always writes the
 * complete payment state so an order migrates off the legacy field in one go.
 */
function paymentPatch(o, change, stamp) {
    const cur = getPayment(o);
    let depositReceived = cur.depositReceived;
    let rentalReceived = cur.rentalReceived;
    let outcome = cur.depositOutcome;
    let keptAmount = cur.depositOutcome === "partial" ? cur.depositKept : 0;
    let keptReason = o.depositKeptReason || "";
    if (change.kind === "deposit") {
        depositReceived = change.received && cur.deposit > 0;
        if (!depositReceived) {
            outcome = null;
            keptAmount = 0;
            keptReason = "";
        }
    }
    else if (change.kind === "rental") {
        rentalReceived = change.received;
    }
    else if (change.kind === "full") {
        rentalReceived = true;
        depositReceived = cur.deposit > 0;
    }
    else if (change.kind === "settle") {
        if (!depositReceived)
            return {};
        const kept = change.outcome === "kept" ? cur.deposit
            : change.outcome === "partial" ? Math.min(cur.deposit, Math.max(0, Math.round(change.keptAmount || 0)))
                : 0;
        outcome = kept >= cur.deposit ? "kept" : kept <= 0 ? "refunded" : "partial";
        keptAmount = outcome === "partial" ? kept : 0;
        keptReason = outcome === "refunded" ? "" : (change.reason || "");
    }
    else if (change.kind === "unsettle") {
        outcome = null;
        keptAmount = 0;
        keptReason = "";
    }
    const keep = (prev, on) => (on ? (prev || stamp) : null);
    return {
        paymentV2: true,
        depositReceivedAt: keep(o.paymentV2 ? o.depositReceivedAt : null, depositReceived),
        rentalReceivedAt: keep(o.paymentV2 ? o.rentalReceivedAt : null, rentalReceived),
        depositOutcome: outcome,
        depositKeptAmount: keptAmount,
        depositKeptReason: keptReason,
        depositSettledAt: outcome ? (o.paymentV2 && o.depositSettledAt && cur.depositOutcome === outcome ? o.depositSettledAt : stamp) : null,
        paymentStatus: legacyPaymentStatus({ deposit: cur.deposit, depositReceived, rentalReceived, depositOutcome: outcome }),
    };
}
/** Agreement is in place: signed, or covered by a parent order. */
function agreementOk(o) {
    return !!o.agreementSigned || !!o.parentOrderId;
}
/** Steps still open when gear is handed over. Marking pickup with any of these needs a reason. */
function pickupGaps(o) {
    const p = getPayment(o);
    const gaps = [];
    if (p.balanceDue > 0)
        gaps.push({ step: "payment", label: `RM ${p.balanceDue} unpaid` });
    if (!agreementOk(o))
        gaps.push({ step: "agreement", label: "agreement not signed" });
    return gaps;
}
/** An order can complete once gear is back, rental is received and the deposit is refunded or kept. */
function canComplete(o) {
    const p = getPayment(o);
    return getStage(o) === "returned" && p.rentalReceived && !p.depositHeld;
}
function agoLabel(ms, now) {
    if (!ms)
        return "";
    const mins = Math.max(0, Math.round((now.getTime() - ms) / 60000));
    if (mins < 60)
        return `${Math.max(1, mins)} min ago`;
    const hours = Math.round(mins / 60);
    if (hours < 24)
        return `${hours} hour${hours === 1 ? "" : "s"} ago`;
    const days = Math.round(hours / 24);
    return `${days} day${days === 1 ? "" : "s"} ago`;
}
function sentRecently(ts, now) {
    const ms = toMillis(ts);
    return ms > 0 && now.getTime() - ms < DAY;
}
function pickupTag(dStart) {
    if (dStart < 0)
        return { tag: "Pickup overdue", tone: "danger" };
    if (dStart === 0)
        return { tag: "Pickup today", tone: "warn" };
    if (dStart === 1)
        return { tag: "Pickup tomorrow", tone: "warn" };
    return { tag: `Pickup in ${dStart} days`, tone: "neutral" };
}
const REVIEW_WINDOW_DAYS = 14;
function getNextAction(o, now = new Date()) {
    var _a, _b, _c, _d;
    const stage = getStage(o);
    const p = getPayment(o);
    const dStart = daysUntil((_a = o.bookingDates) === null || _a === void 0 ? void 0 : _a.start, now);
    const dEnd = daysUntil((_b = o.bookingDates) === null || _b === void 0 ? void 0 : _b.end, now);
    const base = { whatsapp: false, priority: 50 };
    if (stage === "cancelled") {
        return Object.assign(Object.assign({}, base), { key: "none", label: "", reason: o.cancelReason ? `Cancelled: ${o.cancelReason}` : "Cancelled", tag: "Cancelled", tone: "neutral", group: "done", priority: 99 });
    }
    if (stage === "completed") {
        if (o.reviewTokenUsed) {
            return Object.assign(Object.assign({}, base), { key: "none", label: "", reason: "Customer left a review", tag: "Reviewed", tone: "good", group: "done", priority: 95 });
        }
        const doneMs = toMillis(o.completedAt);
        const recent = doneMs > 0 && now.getTime() - doneMs < REVIEW_WINDOW_DAYS * DAY;
        if (o.reviewToken && !o.reviewTokenSentAt && recent) {
            return Object.assign(Object.assign({}, base), { key: "send_review", label: "Send review link", reason: "Completed. Ask the customer for a review", tag: "Review not requested", tone: "info", group: "action", whatsapp: true, priority: 40 });
        }
        return Object.assign(Object.assign({}, base), { key: "send_review", label: o.reviewTokenSentAt ? "Resend review link" : "Send review link", reason: o.reviewTokenSentAt ? "Review link sent, no review yet" : "Completed", tag: "Completed", tone: "good", group: "done", whatsapp: true, priority: 90 });
    }
    if (stage === "new") {
        if (o.status === "conflict" || o.stockConflict) {
            return Object.assign(Object.assign({}, base), { key: "resolve_conflict", label: "Review stock conflict", reason: "Requested items exceed your stock for these dates", tag: "Stock conflict", tone: "danger", group: "action", priority: 0 });
        }
        const ago = agoLabel(toMillis(o.createdAt), now);
        const late = toMillis(o.createdAt) > 0 && now.getTime() - toMillis(o.createdAt) > 3600000;
        return Object.assign(Object.assign({}, base), { key: "confirm", label: "Confirm order", whatsapp: true, reason: "Customer is waiting for your reply", tag: ago ? `New · ${ago}` : "New", tone: "info", group: "action", priority: late ? 5 : 10 });
    }
    if (stage === "confirmed") {
        // Dates already over and never updated: go straight to "returned".
        if (dEnd < 0) {
            return Object.assign(Object.assign({}, base), { key: "mark_returned", label: "Mark as returned", reason: "Return date has passed and this order was not updated", tag: "Overdue", tone: "danger", group: "action", priority: 1 });
        }
        const gaps = pickupGaps(o);
        const pt = pickupTag(dStart);
        // Pickup day: handing over is the job, open steps are shown as the reason.
        if (dStart <= 0) {
            const reason = gaps.length ? `${pt.tag}, ${gaps.map(g => g.label).join(", ")}` : `${pt.tag}. Hand over the gear`;
            return Object.assign(Object.assign({}, base), { key: "mark_picked_up", label: "Mark as picked up", reason, tag: pt.tag, tone: gaps.length || dStart < 0 ? "danger" : "warn", group: "action", priority: dStart < 0 ? 2 : 3 });
        }
        const soon = dStart <= 1;
        if (p.nothingReceived && p.total > 0) {
            const waiting = sentRecently(o.paymentRequestedAt, now) && !soon;
            return Object.assign(Object.assign({}, base), { key: "request_payment", label: o.paymentRequestedAt ? "Request payment again" : "Request payment", whatsapp: true, reason: waiting ? "Payment requested, waiting for the customer" : "No payment received yet", tag: soon ? pt.tag : waiting ? "Waiting for payment" : "Unpaid", tone: soon ? "warn" : waiting ? "neutral" : "warn", group: waiting ? "waiting" : "action", priority: soon ? 4 : 20 });
        }
        if (!agreementOk(o)) {
            const waiting = sentRecently(o.agreementSentAt, now) && !soon;
            return Object.assign(Object.assign({}, base), { key: "send_agreement", label: o.agreementSentAt ? "Resend agreement link" : "Send agreement link", whatsapp: true, reason: waiting ? "Agreement link sent, waiting for signature" : "Agreement not signed yet", tag: soon ? pt.tag : waiting ? "Waiting for signature" : "Agreement needed", tone: soon ? "warn" : waiting ? "neutral" : "warn", group: waiting ? "waiting" : "action", priority: soon ? 4 : 22 });
        }
        if (p.balanceDue > 0) {
            const waiting = sentRecently(o.balanceRequestedAt, now) && !soon;
            const what = p.depositReceived && !p.rentalReceived ? `Deposit received, balance RM ${p.balanceDue} unpaid` : `Balance RM ${p.balanceDue} unpaid`;
            return Object.assign(Object.assign({}, base), { key: "request_balance", label: o.balanceRequestedAt ? "Request balance again" : "Request balance", whatsapp: true, reason: waiting ? `Balance RM ${p.balanceDue} requested, waiting for the customer` : what, tag: soon ? pt.tag : waiting ? "Waiting for balance" : "Balance unpaid", tone: soon ? "warn" : waiting ? "neutral" : "warn", group: waiting ? "waiting" : "action", priority: soon ? 4 : 24 });
        }
        return Object.assign(Object.assign({}, base), { key: "pickup_reminder", label: o.pickupReminderSentAt ? "Send pickup reminder again" : "Send pickup reminder", whatsapp: true, reason: `Paid and signed. Pickup on ${formatShortDate((_c = o.bookingDates) === null || _c === void 0 ? void 0 : _c.start)}`, tag: pt.tag, tone: "good", group: "waiting", priority: 60 + Math.min(dStart, 30) });
    }
    if (stage === "picked_up") {
        if (dEnd < 0) {
            const n = -dEnd;
            return Object.assign(Object.assign({}, base), { key: "mark_returned", label: "Mark as returned", reason: `Return was due ${n === 1 ? "yesterday" : `${n} days ago`}, not marked returned`, tag: "Overdue", tone: "danger", group: "action", priority: 1 });
        }
        if (dEnd === 0) {
            return Object.assign(Object.assign({}, base), { key: "mark_returned", label: "Mark as returned", reason: p.balanceDue > 0 ? `Return today, RM ${p.balanceDue} still unpaid` : "Gear is due back today", tag: "Return today", tone: "warn", group: "action", priority: 3 });
        }
        if (p.balanceDue > 0) {
            return Object.assign(Object.assign({}, base), { key: "request_balance", label: "Request balance", whatsapp: true, reason: `On trip, RM ${p.balanceDue} still unpaid`, tag: "Balance unpaid", tone: "warn", group: "action", priority: 15 });
        }
        return Object.assign(Object.assign({}, base), { key: "return_reminder", label: o.returnReminderSentAt ? "Send return reminder again" : "Send return reminder", whatsapp: true, reason: `On trip. Returns ${formatShortDate((_d = o.bookingDates) === null || _d === void 0 ? void 0 : _d.end)}`, tag: dEnd === 1 ? "Returns tomorrow" : "On trip", tone: "good", group: "waiting", priority: 70 + Math.min(dEnd, 30) });
    }
    // stage === "returned"
    if (!p.rentalReceived) {
        return Object.assign(Object.assign({}, base), { key: "request_balance", label: "Request balance", whatsapp: true, reason: `Gear returned, rental RM ${p.rental} still unpaid`, tag: "Balance unpaid", tone: "danger", group: "action", priority: 6 });
    }
    if (p.depositHeld) {
        return Object.assign(Object.assign({}, base), { key: "settle_deposit", label: "Settle deposit", reason: `Deposit RM ${p.deposit} still held`, tag: "Returned", tone: "warn", group: "action", priority: 8 });
    }
    return Object.assign(Object.assign({}, base), { key: "complete", label: "Complete order", reason: "Everything is settled", tag: "Returned", tone: "good", group: "action", priority: 9 });
}
function summarize(orders, now = new Date()) {
    const s = { action: 0, waiting: 0, done: 0, toCollect: 0, depositsHeld: 0 };
    for (const o of orders) {
        if (o.deleted)
            continue;
        s[getNextAction(o, now).group]++;
        const stage = getStage(o);
        if (stage === "confirmed" || stage === "picked_up" || stage === "returned") {
            const p = getPayment(o);
            s.toCollect += p.balanceDue;
            if (p.depositHeld)
                s.depositsHeld += p.deposit;
        }
    }
    return s;
}
/** Orders of one group, most urgent first. */
function sortForGroup(orders, group, now = new Date()) {
    const rows = orders
        .filter(o => !o.deleted)
        .map(o => ({ o, a: getNextAction(o, now) }))
        .filter(r => r.a.group === group);
    if (group === "done") {
        rows.sort((x, y) => (toMillis(y.o.completedAt || y.o.cancelledAt || y.o.createdAt) - toMillis(x.o.completedAt || x.o.cancelledAt || x.o.createdAt)));
    }
    else {
        rows.sort((x, y) => {
            var _a, _b;
            return x.a.priority - y.a.priority
                || (((_a = x.o.bookingDates) === null || _a === void 0 ? void 0 : _a.start) || "").localeCompare(((_b = y.o.bookingDates) === null || _b === void 0 ? void 0 : _b.start) || "")
                || toMillis(x.o.createdAt) - toMillis(y.o.createdAt);
        });
    }
    return rows.map(r => r.o);
}
/** Line total for an item: the cart's own figure when saved, otherwise price × qty. */
function itemLineTotal(i) {
    return typeof i.lineTotal === "number" ? i.lineTotal : (i.price || 0) * (i.qty || 0);
}
/** Price breakdown exactly as the cart showed it, using whatever the order saved. */
function priceBreakdown(o) {
    const rows = [];
    const p = getPayment(o);
    if (typeof o.subtotal === "number")
        rows.push({ label: "Subtotal", amount: o.subtotal, kind: "plain" });
    if (o.autoDiscount)
        rows.push({ label: "Extended stay discount", amount: -o.autoDiscount, kind: "discount" });
    if (o.minSpendDiscount)
        rows.push({ label: "Spend reward", amount: -o.minSpendDiscount, kind: "discount" });
    if (o.bundleDiscount)
        rows.push({ label: "Bundle deal", amount: -o.bundleDiscount, kind: "discount" });
    if (o.promoCode && o.promoDiscount)
        rows.push({ label: "Promo code", code: o.promoCode, amount: -o.promoDiscount, kind: "discount" });
    if (o.comboApplied && typeof o.comboFee === "number") {
        rows.push({ label: o.comboSavings ? `Delivery + setup combo (saved RM ${o.comboSavings})` : "Delivery + setup combo", amount: o.comboFee, kind: "plain" });
    }
    else {
        if (o.setupFeeTotal)
            rows.push({ label: "Setup fee", amount: o.setupFeeTotal, kind: "plain" });
        if (o.deliveryQuotePending)
            rows.push({ label: "Delivery fee", text: "To be quoted", kind: "plain" });
        else if (o.deliveryFee)
            rows.push({ label: o.deliveryZone ? `Delivery fee · ${o.deliveryZone}` : "Delivery fee", amount: o.deliveryFee, kind: "plain" });
    }
    if (o.serviceFee)
        rows.push({ label: "Service fee", amount: o.serviceFee, kind: "plain" });
    if (p.deposit > 0) {
        rows.push({ label: "Rental", amount: p.rental, kind: "strong" });
        rows.push({ label: "Security deposit (refundable)", amount: p.deposit, kind: "plain" });
    }
    rows.push({ label: o.deliveryQuotePending ? "Total (excl. delivery)" : "Total", amount: p.total, kind: "total" });
    return rows;
}
exports.SKIP_REASONS = ["Paying on return", "Paying cash at pickup", "Regular customer", "Agreement signed on paper", "Other reason"];
exports.CANCEL_REASONS = ["Customer did not reply", "Customer cancelled", "Dates not available", "Item not available", "Price not agreed", "Other reason"];
exports.KEEP_REASONS = ["Damage", "Missing item", "Late return", "Cleaning"];
//# sourceMappingURL=orderFlow.js.map