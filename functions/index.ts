// functions/index.ts
// Deploy with: firebase deploy --only functions

// Booking dates and "today" are Malaysian dates
process.env.TZ = "Asia/Kuala_Lumpur";

import { onDocumentCreated } from "firebase-functions/v2/firestore";
import { initializeApp } from "firebase-admin/app";
import { getFirestore, FieldValue } from "firebase-admin/firestore";
import { notifyVendor } from "./push";
import * as msg from "./messages";

initializeApp();

const db = getFirestore();

// Customer lookups (my bookings, review links); orders can't be listed from the browser
// Scheduled reminders: unconfirmed bookings, what needs doing each morning, and tomorrow's pickups/returns
export { nudgeUnconfirmedBookings, morningVendorReminder, dayBeforeVendorReminder } from "./reminders";

export { lookupBookingsByPhone, lookupOrderByReviewToken } from "./lookups";
export { adminPrivacyCleanup } from "./privacyCleanup";
import { linkAgreementToOrder } from "./agreementLink";
import { refundCreditForReview } from "./reviewCredit";
import { chargeLeadCredit, DEFAULT_HOURLY_CAP } from "./leadCredit";

// Trigger on every new analytics doc (new order/inquiry)
export const onNewOrder = onDocumentCreated(
  "analytics/{docId}",
  async (event) => {
    const data = event.data?.data();
    if (!data) return;

    if (data.type !== "whatsapp_lead") return;

    const { vendorId, visitorId } = data;
    if (!vendorId) return;

    // ── Credit deduction (Admin SDK bypasses Firestore security rules) ──────
    // Deduct 1 credit per unique visitorId per vendor per 24 hours.
    // Dedup is done atomically inside a transaction by reading a per-visitor
    // doc at vendors/{vendorId}/leadCredits/{visitorId}.
    console.log(`onNewOrder fired: vendorId=${vendorId} visitorId=${visitorId || "MISSING"}`);
    if (visitorId) {
      try {
        const cfg = (await db.doc("settings/payment_config").get()).data();
        const cap = Number(cfg?.leadCreditHourlyCap) > 0 ? Number(cfg?.leadCreditHourlyCap) : DEFAULT_HOURLY_CAP;
        const res = await chargeLeadCredit(db, vendorId, String(visitorId), cap);
        if (res.deducted) {
          await event.data!.ref.update({ creditDeducted: true });
          console.log(`Credit deducted for vendor=${vendorId} visitor=${visitorId}`);
        } else {
          if (res.reason === "hourly_cap") await event.data!.ref.update({ creditSkipped: "hourly_cap" });
          console.log(`Credit NOT deducted for vendor=${vendorId} visitor=${visitorId}: ${res.reason}`);
        }
      } catch (e) {
        console.error("Credit deduction error:", e);
      }
    } else {
      console.warn(`Skipping credit deduction — no visitorId on analytics doc ${event.data?.id}`);
    }
    // ────────────────────────────────────────────────────────────────────────

    // The vendor alert is sent from onOrderCreated, after the stock check,
    // so one booking gives one alert (new booking, or stock clash).
  }
);

// Trigger on agreement signed
export const onAgreementSigned = onDocumentCreated(
  "agreements/{docId}",
  async (event) => {
    const data = event.data?.data();
    if (!data) return;

    const { vendorId, customerName, customerPhone, orderId } = data;
    if (!vendorId) return;

    // Link agreement to order (only a real, open order of this vendor)
    const link = await linkAgreementToOrder(db, event.data?.id || "", data);
    if (orderId && !link.linked && (link.reason === "order_not_found" || link.reason === "other_vendor")) {
      // Not a real order of this vendor: nothing to count or notify.
      return;
    }

    if (link.linked) {
      // Update calendar availability entries with customer info
      try {
        const availSnap = await db
          .collection(`vendors/${vendorId}/availability`)
          .where("orderId", "==", orderId)
          .get();

        const batch = db.batch();
        availSnap.docs.forEach((doc) => {
          batch.update(doc.ref, {
            customer: customerName || "",
            phone: customerPhone || "",
          });
        });

        if (!availSnap.empty) {
          await batch.commit();
          console.log(`Updated ${availSnap.size} availability entries for order ${orderId}`);
        }
      } catch (e) {
        console.error("Availability sync error:", e);
      }
    }

    // Increment vendor order tally
    try {
      await db.doc(`vendors/${vendorId}`).update({
        order_count: FieldValue.increment(1),
        total_orders: FieldValue.increment(1),
      });
    } catch (e) {
      console.error("Tally update error:", e);
    }

    // Send push notification (celebrate milestones on the vendor's booking count)
    let totalOrders: number | undefined;
    let bookingDates: { start?: string; end?: string } | undefined;
    try {
      totalOrders = (await db.doc(`vendors/${vendorId}`).get()).data()?.total_orders;
      if (orderId) bookingDates = (await db.doc(`orders/${orderId}`).get()).data()?.bookingDates;
    } catch (e) {
      console.error("Agreement alert lookup error:", e);
    }
    await notifyVendor(vendorId, {
      type: "agreement_signed",
      ...msg.agreementSigned(customerName, bookingDates, link.linked ? totalOrders : undefined),
      url: "/store?tab=orders",
      refId: orderId || event.params.docId,
    });

    console.log(`Agreement notification sent to vendor ${vendorId}`);
  }
);

// Trigger on review submitted
export const onReviewCreated = onDocumentCreated(
  "reviews/{docId}",
  async (event) => {
    const data = event.data?.data();
    if (!data) return;

    const { vendorId, orderId, rating, ratings } = data;
    if (!vendorId || !rating) return;

    // 1. Mark review token as used on order
    if (orderId) {
      try {
        await db.doc(`orders/${orderId}`).update({
          reviewTokenUsed: true,
        });
        console.log(`Order ${orderId} review token marked as used`);
      } catch (e) {
        console.error(`Failed to update order ${orderId}:`, e);
      }
    }

    // 1b. Reward: 1 credit back for a reviewed, completed order (only a
    // credit that was charged for it, once). See reviewCredit.ts.
    if (orderId) {
      try {
        if (await refundCreditForReview(db, vendorId, orderId)) {
          console.log(`Credit refunded to vendor ${vendorId} for reviewed order ${orderId}`);
        }
      } catch (e) {
        console.error("Credit refund error:", e);
      }
    }

    // 2. Update vendor rating aggregates (overall + per-category)
    try {
      const vendorRef = db.doc(`vendors/${vendorId}`);
      const vendorSnap = await vendorRef.get();
      const vendorData = vendorSnap.data();

      const currentCount = vendorData?.reviewCount || 0;
      const currentRating = vendorData?.rating || 0;
      const currentBreakdown = vendorData?.ratingBreakdown || { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };

      const newCount = currentCount + 1;
      const newRating = ((currentRating * currentCount) + rating) / newCount;
      const roundedRating = Math.round(rating);
      const newBreakdown = { ...currentBreakdown, [roundedRating]: (currentBreakdown[roundedRating] || 0) + 1 };

      const currentCategoryAvg = vendorData?.categoryRatings || {};
      const newCategoryAvg: Record<string, number> = {};
      if (ratings && typeof ratings === "object") {
        for (const [key, val] of Object.entries(ratings)) {
          const prev = currentCategoryAvg[key] || 0;
          newCategoryAvg[key] = Math.round(((prev * currentCount + (val as number)) / newCount) * 10) / 10;
        }
      }

      await vendorRef.update({
        reviewCount: newCount,
        rating: Math.round(newRating * 10) / 10,
        ratingBreakdown: newBreakdown,
        ...(Object.keys(newCategoryAvg).length > 0 ? { categoryRatings: newCategoryAvg } : {}),
      });

      console.log(`Vendor ${vendorId} rating updated: ${newRating.toFixed(1)} (${newCount} reviews)`);
    } catch (e) {
      console.error("Vendor rating update error:", e);
    }

    // 3. Send notification to vendor
    try {
      await notifyVendor(vendorId, {
        type: "new_review",
        ...msg.newReview(data.customerName, rating),
        url: "/store?tab=reviews",
        refId: event.params.docId,
      });
    } catch (e) {
      console.error("Review notification error:", e);
    }
  }
);

// Trigger on new order — validate stock server-side to prevent overbooking
export const onOrderCreated = onDocumentCreated(
  "orders/{orderId}",
  async (event) => {
    const data = event.data?.data();
    if (!data) return;

    const { vendorId, items, bookingDates } = data;
    if (!vendorId) return;

    // One alert per booking: "new booking", or "stock clash" when stock is short
    const alertNewBooking = () => notifyVendor(vendorId, {
      type: "new_order",
      ...msg.newBooking(data),
      url: "/store?tab=orders",
      refId: event.params.orderId,
    }).catch((e) => console.error("New booking notification error:", e));

    if (!items || !bookingDates?.start || !bookingDates?.end) {
      await alertNewBooking();
      return;
    }

    // Skip if already marked (e.g. re-trigger)
    if (data.stockValidated) return;
    let clash = false;

    try {
      const conflicts: string[] = [];
      const startDate = new Date(bookingDates.start);
      const endDate = new Date(bookingDates.end);

      for (const item of items) {
        if (!item.id) continue;

        // Get gear doc for total stock
        const gearSnap = await db.doc(`gear/${item.id}`).get();
        const gearData = gearSnap.data();
        if (!gearData) continue;

        const totalStock = gearData.stock || 0;

        // Count already booked qty for overlapping dates
        const availSnap = await db
          .collection(`vendors/${vendorId}/availability`)
          .where("itemId", "==", item.id)
          .where("type", "==", "booking")
          .get();

        let bookedQty = 0;
        for (const doc of availSnap.docs) {
          const entry = doc.data();
          const eStart = new Date(entry.start);
          const eEnd = new Date(entry.end || entry.start);
          // Check date overlap
          if (eStart <= endDate && eEnd >= startDate) {
            // Exclude entries from this same order (in case of re-validation)
            if (entry.orderId !== event.data?.id) {
              bookedQty += entry.qty || 0;
            }
          }
        }

        const remaining = totalStock - bookedQty;
        const requested = item.qty || 1;

        if (requested > remaining) {
          conflicts.push(`${item.name}: requested ${requested}, only ${Math.max(0, remaining)} available`);
        }
      }

      // Update order with validation result
      const updateData: Record<string, any> = {
        stockValidated: true,
        stockValidatedAt: new Date(),
      };

      if (conflicts.length > 0) {
        updateData.stockConflict = true;
        updateData.stockConflictDetails = conflicts;
        updateData.status = "conflict";
        clash = true;

        // Notify vendor about conflict
        try {
          await notifyVendor(vendorId, {
            type: "stock_conflict",
            ...msg.stockClash(conflicts, bookingDates),
            url: "/store?tab=orders",
            refId: event.params.orderId,
          });
        } catch (e) {
          console.error("Stock conflict notification error:", e);
        }

        console.log(`Order ${event.data?.id} has stock conflicts: ${conflicts.join(", ")}`);
      } else {
        updateData.stockConflict = false;
      }

      await db.doc(`orders/${event.data?.id}`).update(updateData);
    } catch (e) {
      console.error("Stock validation error:", e);
    }

    if (!clash) await alertNewBooking();
  }
);