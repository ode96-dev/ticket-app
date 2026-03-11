import { query, mutation, MutationCtx, QueryCtx } from "./_generated/server";
import { ConvexError, v } from "convex/values";
import { DURATIONS, WAITING_LIST_STATUS, TICKET_STATUS } from "./constants";
import { components, internal } from "./_generated/api";
import { MINUTE, RateLimiter } from "@convex-dev/rate-limiter";
import { Id } from "./_generated/dataModel";

// NOTE: Ensure you export the internal logic function from your waitingList.ts file 
// so you can import and call it here.
import { processQueueInternal } from "./waitingList";

export type Metrics = {
    soldTickets: number;
    refundedTickets: number;
    cancelledTickets: number;
    revenue: number;
};

const rateLimiter = new RateLimiter(components.rateLimiter, {
    queueJoin: {
        kind: "fixed window",
        rate: 3,
        period: 30 * MINUTE,
    },
});

/**
 * INTERNAL HELPER: checkAvailability logic
 * Shared between the query and the joinWaitingList mutation
 */
async function getEventAvailabilityInternal(ctx: QueryCtx | MutationCtx, eventId: Id<"events">) {
    const event = await ctx.db.get(eventId);
    if (!event) throw new Error("Event not found");

    const purchasedCount = await ctx.db
        .query("tickets")
        .withIndex("by_event", (q) => q.eq("eventId", eventId))
        .collect()
        .then(
            (tickets) =>
                tickets.filter(
                    (t) =>
                        t.status === TICKET_STATUS.VALID ||
                        t.status === TICKET_STATUS.USED
                ).length
        );

    const now = Date.now();
    const activeOffers = await ctx.db
        .query("waitingList")
        .withIndex("by_event_status", (q) =>
            q.eq("eventId", eventId).eq("status", WAITING_LIST_STATUS.OFFERED)
        )
        .collect()
        .then(
            (entries) => entries.filter((e) => (e.offerExpiresAt ?? 0) > now).length
        );

    const availableSpots = event.totalTickets - (purchasedCount + activeOffers);

    return {
        available: availableSpots > 0,
        availableSpots,
        totalTickets: event.totalTickets,
        purchasedCount,
        activeOffers,
    };
}

export const get = query({
    args: {},
    handler: async (ctx) => {
        return await ctx.db
            .query("events")
            .filter((q) => q.eq(q.field("is_cancelled"), undefined))
            .collect();
    },
});

export const getById = query({
    args: { eventId: v.id("events") },
    handler: async (ctx, { eventId }) => {
        return await ctx.db.get(eventId);
    },
});

export const create = mutation({
    args: {
        name: v.string(),
        description: v.string(),
        location: v.string(),
        eventDate: v.number(),
        price: v.number(),
        totalTickets: v.number(),
        userId: v.string(),
    },
    handler: async (ctx, args) => {
        const eventId = await ctx.db.insert("events", {
            name: args.name,
            description: args.description,
            location: args.location,
            eventDate: args.eventDate,
            price: args.price,
            totalTickets: args.totalTickets,
            userId: args.userId,
        });
        return eventId;
    },
});

export const checkAvailability = query({
    args: { eventId: v.id("events") },
    handler: async (ctx, { eventId }) => {
        return await getEventAvailabilityInternal(ctx, eventId);
    },
});

export const joinWaitingList = mutation({
    args: { eventId: v.id("events"), userId: v.string() },
    handler: async (ctx, { eventId, userId }) => {
        const status = await rateLimiter.limit(ctx, "queueJoin", { key: userId });
        if (!status.ok) {
            throw new ConvexError(
                `You've joined the waiting list too many times. Please wait ${Math.ceil(
                    status.retryAfter / (60 * 1000)
                )} minutes.`
            );
        }

        const existingEntry = await ctx.db
            .query("waitingList")
            .withIndex("by_user_event", (q) =>
                q.eq("userId", userId).eq("eventId", eventId)
            )
            .filter((q) => q.neq(q.field("status"), WAITING_LIST_STATUS.EXPIRED))
            .first();

        if (existingEntry) {
            throw new Error("Already in waiting list for this event");
        }

        const event = await ctx.db.get(eventId);
        if (!event) throw new Error("Event not found");

        // CALLING THE INTERNAL HELPER INSTEAD OF THE REGISTERED QUERY
        const { available } = await getEventAvailabilityInternal(ctx, eventId);

        const now = Date.now();

        if (available) {
            const waitingListId = await ctx.db.insert("waitingList", {
                eventId,
                userId,
                status: WAITING_LIST_STATUS.OFFERED,
                offerExpiresAt: now + DURATIONS.TICKET_OFFER,
            });

            await ctx.scheduler.runAfter(
                DURATIONS.TICKET_OFFER,
                internal.waitingList.expireOffer,
                {
                    waitingListId,
                    eventId,
                }
            );
        } else {
            await ctx.db.insert("waitingList", {
                eventId,
                userId,
                status: WAITING_LIST_STATUS.WAITING,
            });
        }

        return {
            success: true,
            status: available ? WAITING_LIST_STATUS.OFFERED : WAITING_LIST_STATUS.WAITING,
            message: available
                ? "Ticket offered - you have 15 minutes to purchase"
                : "Added to waiting list",
        };
    },
});

export const purchaseTicket = mutation({
    args: {
        eventId: v.id("events"),
        userId: v.string(),
        waitingListId: v.id("waitingList"),
        paymentInfo: v.object({
            paymentIntentId: v.string(),
            amount: v.number(),
        }),
    },
    handler: async (ctx, { eventId, userId, waitingListId, paymentInfo }) => {
        const waitingListEntry = await ctx.db.get(waitingListId);
        if (!waitingListEntry || waitingListEntry.status !== WAITING_LIST_STATUS.OFFERED) {
            throw new Error("Invalid waiting list status");
        }

        if (waitingListEntry.userId !== userId) {
            throw new Error("User ID mismatch");
        }

        const event = await ctx.db.get(eventId);
        if (!event || event.is_cancelled) {
            throw new Error("Event not found or cancelled");
        }

        await ctx.db.insert("tickets", {
            eventId,
            userId,
            purchasedAt: Date.now(),
            status: TICKET_STATUS.VALID,
            paymentIntentId: paymentInfo.paymentIntentId,
            amount: paymentInfo.amount,
        });

        await ctx.db.patch(waitingListId, {
            status: WAITING_LIST_STATUS.PURCHASED,
        });

        // CALLING THE INTERNAL HELPER IMPORTED FROM waitingList.ts
        await processQueueInternal(ctx, { eventId });

        return { success: true };
    },
});

export const getUserTickets = query({
    args: { userId: v.string() },
    handler: async (ctx, { userId }) => {
        const tickets = await ctx.db
            .query("tickets")
            .withIndex("by_user", (q) => q.eq("userId", userId))
            .collect();

        return await Promise.all(
            tickets.map(async (ticket) => {
                const event = await ctx.db.get(ticket.eventId);
                return { ...ticket, event };
            })
        );
    },
});

export const getUserWaitingList = query({
    args: { userId: v.string() },
    handler: async (ctx, { userId }) => {
        const entries = await ctx.db
            .query("waitingList")
            .withIndex("by_user", (q) => q.eq("userId", userId))
            .collect();

        return await Promise.all(
            entries.map(async (entry) => {
                const event = await ctx.db.get(entry.eventId);
                return { ...entry, event };
            })
        );
    },
});

export const getEventAvailability = query({
    args: { eventId: v.id("events") },
    handler: async (ctx, { eventId }) => {
        const result = await getEventAvailabilityInternal(ctx, eventId);
        return {
            isSoldOut: !result.available,
            ...result,
            remainingTickets: Math.max(0, result.availableSpots),
        };
    },
});

export const search = query({
    args: { searchTerm: v.string() },
    handler: async (ctx, { searchTerm }) => {
        const events = await ctx.db
            .query("events")
            .filter((q) => q.eq(q.field("is_cancelled"), undefined))
            .collect();

        return events.filter((event) => {
            const term = searchTerm.toLowerCase();
            return (
                event.name.toLowerCase().includes(term) ||
                event.description.toLowerCase().includes(term) ||
                event.location.toLowerCase().includes(term)
            );
        });
    },
});

export const getSellerEvents = query({
    args: { userId: v.string() },
    handler: async (ctx, { userId }) => {
        const events = await ctx.db
            .query("events")
            .filter((q) => q.eq(q.field("userId"), userId))
            .collect();

        return await Promise.all(
            events.map(async (event) => {
                const tickets = await ctx.db
                    .query("tickets")
                    .withIndex("by_event", (q) => q.eq("eventId", event._id))
                    .collect();

                const valid = tickets.filter(t => t.status === "valid" || t.status === "used").length;
                const metrics: Metrics = {
                    soldTickets: valid,
                    refundedTickets: tickets.filter(t => t.status === "refunded").length,
                    cancelledTickets: tickets.filter(t => t.status === "cancelled").length,
                    revenue: valid * event.price,
                };
                return { ...event, metrics };
            })
        );
    },
});

export const updateEvent = mutation({
    args: {
        eventId: v.id("events"),
        name: v.string(),
        description: v.string(),
        location: v.string(),
        eventDate: v.number(),
        price: v.number(),
        totalTickets: v.number(),
    },
    handler: async (ctx, args) => {
        const { eventId, ...updates } = args;
        const event = await ctx.db.get(eventId);
        if (!event) throw new Error("Event not found");

        const sold = await ctx.db
            .query("tickets")
            .withIndex("by_event", (q) => q.eq("eventId", eventId))
            .filter((q) => q.or(q.eq(q.field("status"), "valid"), q.eq(q.field("status"), "used")))
            .collect();

        if (updates.totalTickets < sold.length) {
            throw new Error(`Cannot reduce tickets below sold amount: ${sold.length}`);
        }

        await ctx.db.patch(eventId, updates);
        return eventId;
    },
});

export const cancelEvent = mutation({
    args: { eventId: v.id("events") },
    handler: async (ctx, { eventId }) => {
        const event = await ctx.db.get(eventId);
        if (!event) throw new Error("Event not found");

        const activeTickets = await ctx.db
            .query("tickets")
            .withIndex("by_event", (q) => q.eq("eventId", eventId))
            .filter((q) => q.or(q.eq(q.field("status"), "valid"), q.eq(q.field("status"), "used")))
            .collect();

        if (activeTickets.length > 0) {
            throw new Error("Refund tickets before cancelling.");
        }

        await ctx.db.patch(eventId, { is_cancelled: true });

        const waiting = await ctx.db
            .query("waitingList")
            .withIndex("by_event_status", (q) => q.eq("eventId", eventId))
            .collect();

        for (const entry of waiting) {
            await ctx.db.delete(entry._id);
        }

        return { success: true };
    },
});