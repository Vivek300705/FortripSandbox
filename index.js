#!/usr/bin/env node
import { randomBytes } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { createServer } from "node:http";
import { pathToFileURL } from "node:url";

const SCHEMAS = JSON.parse(readFileSync(new URL("./schemas.json", import.meta.url), "utf8")); // the request bodies in Fortrip's OpenAPI file
const DAY = 86_400_000;
const CNY = 7; // yuan for a dollar: made up
const LIMITS = { hotels_search: 10, hotels_offers: 20, hotels_read: 30, orders_create: 20, orders_read: 60, orders_cancel: 10, orders_pay: 10 };

// What each test hotel does with a booking. Prices are cents for a room and a night.
const HOTELS = [
  { does: "confirms", name: "Always Confirms Hotel", stars: 3, price: 6000 },
  { does: "waits", name: "Slow To Confirm Inn", stars: 2, price: 5000 },
  { does: "refuses", name: "Cannot Confirm Hotel", stars: 3, price: 7000 },
  { does: "attention", name: "Needs Attention Hotel", stars: 3, price: 7500 },
  { does: "raises", name: "Price Goes Up Hotel", stars: 4, price: 9000 },
  { does: "sells_out", name: "Sells Out Hotel", stars: 4, price: 9500 },
  { does: "keeps", name: "Refuses Cancellation Hotel", stars: 3, price: 8000 },
  { does: "loses", name: "Answer Gets Lost Hotel", stars: 3, price: 6500 },
  { does: "costly", name: "Too Dear For A Token Hotel", stars: 5, price: 60000 },
].map((hotel, i) => ({ ...hotel, hotelId: `htl_test${i + 1}`, roomTypeId: `rmt_test${i + 1}`, location: { lat: 35.0 + i / 200, lng: 135.76 }, amenities: i % 2 ? ["wifi"] : ["wifi", "parking"] }));
const KYOTO = { placeId: "plc_kyoto", name: "Kyoto", localName: null, kind: "settlement", cityLike: true, population: 1459640, region: null, countryCode: "JP", location: { lat: 35.021, lng: 135.754 } };
const SPRINGFIELDS = ["Illinois", "Missouri"].map((state) => ({ ...KYOTO, placeId: `plc_springfield${state}`, name: "Springfield", population: 150000, countryCode: "US", region: { placeId: `plc_${state}`, name: state, localName: null }, location: { lat: 39, lng: -90 } }));

const id = (prefix) => `${prefix}_${randomBytes(10).toString("hex")}`;
const instant = (ms = Date.now()) => new Date(ms).toISOString().replace(/\.\d+Z$/, "Z");
const money = (cents, currency = "USD") => ({ amount: (cents / 100).toFixed(2), currency });
const cents = ({ amount }) => Math.round(Number(amount) * 100);
const text = (value) => ({ text: value, locale: "en" });
const escape = (value) => String(value).replace(/[&<>"']/g, (sign) => `&#${sign.charCodeAt(0)};`);

class Refusal extends Error {
  constructor(status, code, message, { details, pointer, after, headers } = {}) {
    super(message);
    Object.assign(this, { status, headers, body: { code, message, ...(pointer && { pointer }), retryable: after !== undefined, ...(after !== undefined && { retryAfterSeconds: after }), ...(details && { details }) } });
  }
}
const invalid = (pointer, message, status = 400, headers) => new Refusal(status, "invalid_request", message, { pointer, details: { issues: [{ pointer, message }] }, headers });
const notFound = (what, status = 404) => new Refusal(status, "not_found", `No such ${what}.`);

/** Checks a value and throws on the first problem. Knows the JSON Schema words that these schemas use. */
function check(schema, value, at = "") {
  if (schema.oneOf) {
    const option = schema.oneOf.find(({ properties }) => properties.kind.const === value?.kind);
    if (!option) throw invalid(`${at}/kind`, `must be one of: ${schema.oneOf.map(({ properties }) => properties.kind.const).join(", ")}`);
    return check(option, value, at);
  }
  const kind = value === null ? "null" : Array.isArray(value) ? "array" : typeof value;
  if (kind !== (schema.type === "integer" ? "number" : schema.type) || (schema.type === "integer" && !Number.isInteger(value))) throw invalid(at, `must be ${schema.type}`);
  if (schema.enum && !schema.enum.includes(value)) throw invalid(at, `must be one of: ${schema.enum.join(", ")}`);
  if (schema.pattern && !new RegExp(schema.pattern).test(value)) throw invalid(at, `must match ${schema.pattern}`);
  if (value < schema.minimum || value > schema.maximum) throw invalid(at, "is out of range");
  if (kind === "string" && (value.length < schema.minLength || value.length > schema.maxLength)) throw invalid(at, "has a wrong length");
  if (kind === "array") {
    if (value.length < schema.minItems || value.length > schema.maxItems) throw invalid(at, "has a wrong number of items");
    value.forEach((item, i) => check(schema.items, item, `${at}/${i}`));
  }
  if (kind === "object") {
    for (const key of schema.required ?? []) if (!Object.hasOwn(value, key)) throw invalid(`${at}/${key}`, "is required");
    for (const [key, item] of Object.entries(value)) {
      if (Object.hasOwn(schema.properties, key)) check(schema.properties[key], item, `${at}/${key}`);
      else if (schema.additionalProperties === false) throw invalid(`${at}/${key}`, "is not a known field");
    }
  }
}

function checkStay({ checkIn, checkOut, rooms }) {
  for (const [name, date] of Object.entries({ checkIn, checkOut })) {
    const isDate = /^\d{4}-\d\d-\d\d$/.test(date) && !Number.isNaN(Date.parse(date)) && new Date(date).toISOString().startsWith(date);
    if (!isDate) throw invalid(`/stay/${name}`, "must be a date, yyyy-MM-dd");
  }
  const nights = (Date.parse(checkOut) - Date.parse(checkIn)) / DAY;
  if (nights < 1) throw invalid("/stay/checkOut", "must be after checkIn");
  if (nights > 15) throw new Refusal(422, "stay_unsupported", "A stay is at most 15 nights.", { details: { reason: "max_nights", max: 15 } });
  const today = new Date(Date.now() + 9 * 3_600_000).toISOString().slice(0, 10); // in Kyoto
  if (checkIn < today) throw new Refusal(422, "stay_in_past", "Check-in is already past.", { details: { checkIn, timeZone: "Asia/Tokyo" } });
  if (new Set(rooms.map(({ adults, childrenAges }) => `${adults} ${[...childrenAges].sort()}`)).size > 1) throw new Refusal(422, "stay_unsupported", "Every room needs the same party.", { details: { reason: "mixed_occupancy" } });
  return nights;
}

/** confirmMs: how long the slow hotel, and every cancellation, takes. payMs: how long an order can be paid. */
export function createSandbox({ confirmMs = 5000, payMs = 225 * 60_000, creditCents = 100_000, rateLimits = true } = {}) {
  const accounts = new Map(); // by key
  const offers = new Map();
  const cursors = new Map();
  const tokens = new Map(); // payment token -> order id
  const later = (task) => setTimeout(task, confirmMs).unref();

  function signIn(request) {
    const key = /^Bearer (ak_\S+)$/i.exec(request.headers.authorization ?? "")?.[1];
    if (!key || key === "ak_invalid") throw new Refusal(401, "unauthenticated", "Send a valid API key as `Authorization: Bearer <key>`.");
    if (!accounts.has(key)) accounts.set(key, { key, userId: id("user"), merchant: key.startsWith("ak_merchant"), suspended: key.startsWith("ak_merchant_suspended"), used: 0, orders: new Map(), calls: {} });
    return accounts.get(key);
  }

  function count(account, name, headers) {
    if (!rateLimits) return;
    let window = account.calls[name];
    if (!window || window.ends <= Date.now()) window = account.calls[name] = { calls: 0, ends: Date.now() + 60_000 };
    const seconds = Math.ceil((window.ends - Date.now()) / 1000);
    const over = window.calls >= LIMITS[name];
    if (!over) window.calls++;
    Object.assign(headers, { "ratelimit-limit": LIMITS[name], "ratelimit-remaining": LIMITS[name] - window.calls, "ratelimit-reset": seconds });
    if (over) throw new Refusal(429, "rate_limited", "Too many requests; retry later.", { after: seconds, details: { rateLimit: name } });
  }

  function checkCurrency(account, currency = "USD") {
    if (account.merchant && currency !== "USD") throw new Refusal(422, "currency_unavailable", "Merchant prices are in USD.", { details: { currency } });
    return currency;
  }
  const rate = (account, currency) => (account.merchant ? 0.9 : 1) * (currency === "CNY" ? CNY : 1);

  function offersOf(hotel, stay, nights, account, currency) {
    const rooms = stay.rooms.length;
    const { adults, childrenAges } = stay.rooms[0];
    const freeUntil = Date.parse(stay.checkIn) - DAY - 9 * 3_600_000; // midnight in Kyoto, one day before
    return [
      { label: "Room only", breakfast: false, free: true, factor: 1 },
      { label: "Breakfast included", breakfast: true, free: true, factor: 1.15 },
      { label: "Room only, non-refundable", breakfast: false, free: false, factor: 0.9 },
    ]
      .map(({ label, breakfast, free, factor }) => {
        const night = Math.round(hotel.price * factor * rate(account, currency));
        const total = night * nights * rooms;
        const isFree = free && freeUntil > Date.now();
        const offer = {
          offerId: id("off"),
          hotelId: hotel.hotelId,
          roomTypeId: hotel.roomTypeId,
          roomType: { name: text("Standard Double Room"), beds: text("1 double bed"), areaSqm: { min: 18, max: 18 }, maxOccupancy: Math.max(2, adults + childrenAges.length), window: "yes" },
          roomCount: rooms,
          meals: { known: true, included: breakfast ? ["breakfast"] : [], unspecifiedMainMeals: 0, allInclusive: false, guestsCoveredPerRoom: breakfast ? adults : null, label: text(label) },
          cancellation: {
            status: isFree ? "free" : free ? "partial_penalty" : "non_refundable",
            readAt: instant(),
            freeCancellationEndsAt: isFree ? instant(freeUntil) : null,
            penalties: [{ startsAt: instant(isFree ? freeUntil : Date.now()), amount: money(free ? night * rooms : total, currency) }],
          },
          confirmation: hotel.does === "waits" ? { mode: "on_request", withinMinutes: 60 } : { mode: "instant", withinMinutes: null },
          payAtProperty: { disclosure: "complete", items: [{ kind: "tax", amount: { amount: String(200 * nights * rooms), currency: "JPY" }, mandatory: true }] },
          total: money(total, currency),
          perRoomNight: money(night, currency),
        };
        offers.set(offer.offerId, { offer, hotel, stay, merchant: account.merchant });
        return offer;
      })
      .sort((a, b) => cents(a.total) - cents(b.total));
  }

  // ---- orders ----

  function log(order, type, more) {
    order.history.push({ type, at: instant(), ...more });
    order.updatedAt = instant();
  }

  /** Money is held and the booking goes to the hotel. */
  function book(order) {
    order.status = "confirming";
    order.paid = "authorized";
    log(order, "payment_held", { amount: order.total });
    if (order.does === "waits") return later(() => confirm(order));
    if (order.does === "attention") {
      order.status = "needs_attention";
      return log(order, "needs_attention");
    }
    if (order.does !== "refuses") return confirm(order);
    order.status = "failed";
    order.paid = "released";
    order.failure = { reason: "rate_unavailable" };
    log(order, "hold_released", { amount: order.total });
    log(order, "failed", order.failure);
    if (order.account.merchant) order.account.used -= cents(order.total);
  }

  function confirm(order) {
    order.status = "confirmed";
    order.paid = "paid";
    order.confirmationNumber = "TEST-" + randomBytes(3).toString("hex").toUpperCase();
    log(order, "confirmed");
    log(order, "paid", { amount: order.total });
  }

  /** What cancelling would cost now, as every order shows it. */
  function cancelState(order) {
    const blocked = (blockedBy) => ({ blockedBy, penalty: null, refund: null });
    const { currency } = order.total;
    if (order.status === "awaiting_payment") return { blockedBy: null, penalty: money(0, currency), refund: money(0, currency) };
    if (order.status !== "confirmed") return blocked("order_status");
    if (order.refusedCancellation) return blocked("cancellation_refused");
    if (Date.now() >= Date.parse(order.stay.checkOut)) return blocked("stay_over");
    const penalty = order.offer.cancellation.penalties.filter(({ startsAt }) => Date.parse(startsAt) <= Date.now()).at(-1);
    const kept = penalty ? cents(penalty.amount) : 0;
    return { blockedBy: null, penalty: money(kept, currency), refund: money(cents(order.total) - kept, currency) };
  }

  function expire(order) {
    if (order.status !== "awaiting_payment" || Date.now() < order.expiresAt) return;
    order.status = "expired";
    log(order, "expired");
  }

  function show(order, base, withHistory = true) {
    expire(order);
    const { account, offer, stay, hotel, status, total } = order;
    const open = status === "awaiting_payment";
    const left = order.expiresAt - Date.now();
    const byToken = open && total.currency === "USD" && cents(total) <= 50_000 && left > 15 * 60_000;
    return {
      orderId: order.orderId,
      reference: order.reference,
      status,
      createdAt: order.createdAt,
      updatedAt: order.updatedAt,
      contact: order.contact,
      items: [
        {
          type: "hotel",
          hotel: {
            hotelId: hotel.hotelId,
            name: hotel.name,
            localName: null,
            checkIn: stay.checkIn,
            checkOut: stay.checkOut,
            timeZone: "Asia/Tokyo",
            rooms: stay.rooms.map((room, i) => ({ ...room, guests: order.rooms[i].guests, roomType: offer.roomType, meals: offer.meals })),
            specialRequests: order.specialRequests,
            cancellation: offer.cancellation,
            confirmation: offer.confirmation,
            payAtProperty: offer.payAtProperty,
            confirmationNumber: order.confirmationNumber,
          },
        },
      ],
      subtotal: total,
      coupon: null,
      total,
      billing: account.merchant ? "merchant" : "guest",
      payment: {
        status: order.paid,
        url: open ? `${base}/pay/${order.orderId}?s=${order.secret}` : null,
        expiresAt: open ? instant(order.expiresAt) : null,
        tokenRequest: byToken
          ? {
              handler: {
                id: "stripe_payments",
                type: "com.stripe.payments",
                version: "sandbox",
                spec: "https://docs.stripe.com/agentic-commerce/ucp/stripe-payments-handler",
                schema: "https://ucp.stripe.com/payments/2026-06-25/schema.json",
                available_instruments: [{ type: "card" }, { type: "link", config: { business_profile: "profile_sandbox" } }],
                config: { environment: "testmode", business_profile: "profile_sandbox" },
              },
              usageLimits: { max_amount: cents(total), currency: "usd", expires_at: Math.floor(order.expiresAt / 1000) },
            }
          : null,
      },
      cancel: cancelState(order),
      cancelled: order.cancelled,
      failure: order.failure,
      manageUrl: null,
      ...(withHistory && { history: order.history }),
    };
  }

  const findOrder = (account, orderId) => {
    const order = account.orders.get(orderId);
    if (!order) throw notFound("order");
    expire(order);
    return order;
  };

  const squash = (value) => value.trim().replace(/\s+/g, " ");
  const fingerprint = ({ contact, items: [{ hotel }] }) =>
    JSON.stringify([squash(contact.name), contact.email.toLowerCase(), contact.phone.replace(/[^\d+]/g, ""), hotel.rooms.map(({ guests }) => guests.map(({ firstName, lastName }) => [squash(firstName), squash(lastName)])), hotel.specialRequests ?? ""]);

  function createOrder({ account, body, base, headers }) {
    check(SCHEMAS.order, body);
    const [{ offerId, hotel: wanted }] = body.items;
    if (!/^[^\s@]+@[^\s@]+$/.test(body.contact.email)) throw invalid("/contact/email", "must be an email address");
    wanted.rooms.forEach(({ guests }, room) =>
      guests.forEach((guest, i) => {
        for (const field of ["firstName", "lastName"]) if (!/^[A-Za-z][A-Za-z' .-]*$/.test(guest[field])) throw invalid(`/items/0/hotel/rooms/${room}/guests/${i}/${field}`, "must be in Latin letters, as on the passport");
      }),
    );
    const found = offers.get(offerId);
    if (!found) throw notFound("offer", 422);
    const { offer, hotel, stay } = found;
    const print = fingerprint(body);
    if (found.order) {
      if (!account.orders.has(found.order.orderId) || found.order.print !== print) throw new Refusal(409, "offer_already_ordered", "This offer was ordered with different details.", { details: { orderId: found.order.orderId } });
      headers["idempotent-replayed"] = "true";
      return [200, show(found.order, base)];
    }
    const gone = (reason) => new Refusal(422, "offer_unavailable", "The offer can no longer be ordered.", { details: { offerId, reason } });
    if (found.merchant !== account.merchant) throw gone("refused");
    if (wanted.rooms.length !== offer.roomCount) throw invalid("/items/0/hotel/rooms", `needs ${offer.roomCount}, one for each room of the offer`);
    if (wanted.rooms.some(({ guests }) => guests.length > offer.roomType.maxOccupancy)) throw invalid("/items/0/hotel/rooms", `has more guests than a room sleeps (${offer.roomType.maxOccupancy})`);
    if (hotel.does === "sells_out") throw gone("sold_out");
    if (hotel.does === "raises" && !found.raised) {
      if (!found.next) {
        const { currency } = offer.total;
        const dearer = (amount) => money(Math.round(cents(amount) * 1.05), currency);
        const cancellation = { ...offer.cancellation, penalties: offer.cancellation.penalties.map((penalty) => ({ ...penalty, amount: dearer(penalty.amount) })) };
        found.next = { ...offer, offerId: id("off"), total: dearer(offer.total), perRoomNight: dearer(offer.perRoomNight), cancellation };
        offers.set(found.next.offerId, { ...found, offer: found.next, raised: true, next: undefined });
      }
      throw new Refusal(409, "offer_changed", "The price or a term changed since the offer; nothing was ordered.", {
        details: { changes: [{ field: "total", previous: offer.total, current: found.next.total, worse: true }], offer: found.next },
      });
    }
    const total = cents(offer.total);
    const available = Math.max(0, creditCents - account.used);
    if (account.merchant && (account.suspended || total > available)) {
      const reason = account.suspended ? "account_suspended" : "limit_reached";
      throw new Refusal(402, "credit_unavailable", "The order can't be billed to the credit line; nothing was booked or billed.", { details: { orderId: null, reason, available: money(available) } });
    }
    const order = {
      account, offer, hotel, stay, print,
      does: hotel.does,
      orderId: id("ord"),
      reference: "FT-" + randomBytes(4).toString("hex").toUpperCase(),
      secret: randomBytes(12).toString("hex"),
      status: "awaiting_payment",
      paid: "unpaid",
      createdAt: instant(),
      updatedAt: instant(),
      expiresAt: Date.now() + payMs,
      contact: body.contact,
      rooms: wanted.rooms,
      specialRequests: wanted.specialRequests || null,
      total: offer.total,
      confirmationNumber: null,
      cancelled: null,
      failure: null,
      history: [],
    };
    log(order, "ordered", { by: "assistant", priceMatch: null });
    account.orders.set(order.orderId, order);
    found.order = order;
    if (account.merchant) {
      account.used += total;
      book(order);
    }
    if (hotel.does === "loses") return []; // the order is made, and the connection breaks
    const refused = body.couponCode && { couponRefused: { code: body.couponCode, reason: account.merchant ? "merchant_order" : "not_found" } };
    return [201, { ...show(order, base), ...refused }];
  }

  function cancelOrder({ account, body, base, params }) {
    const order = findOrder(account, params[0]);
    check(SCHEMAS.cancel, body);
    const { expectedStatus, maximumPenalty } = body;
    if (["closed", "expired", "cancelling", "cancelled"].includes(order.status)) return [200, show(order, base)];
    const { orderId, status, total } = order;
    if (maximumPenalty.currency !== total.currency) throw invalid("/maximumPenalty/currency", `must be the order's currency, ${total.currency}`);
    const cancel = cancelState(order);
    const details = { orderId, status, cancel };
    if (status !== expectedStatus && ["awaiting_payment", "confirmed"].includes(status)) throw new Refusal(409, "cancellation_changed", "The order's status changed; nothing was cancelled.", { details });
    if (cancel.blockedBy) throw new Refusal(409, "order_not_cancellable", "The order can't be cancelled now; nothing changed.", { details });
    if (cents(cancel.penalty) > cents(maximumPenalty)) throw new Refusal(409, "cancellation_changed", "The penalty is above maximumPenalty; nothing was cancelled.", { details });
    if (status === "awaiting_payment") {
      order.status = "closed";
      log(order, "closed");
      return [200, show(order, base)];
    }
    order.status = "cancelling";
    log(order, "cancellation_requested", { by: "assistant" });
    later(() => {
      if (order.does === "keeps") {
        order.status = "confirmed";
        order.refusedCancellation = true;
        return log(order, "cancellation_refused");
      }
      const { penalty, refund } = cancel;
      order.status = "cancelled";
      order.cancelled = { at: instant(), penalty, refund };
      log(order, "cancelled", { penalty, refund });
      if (!cents(refund)) return;
      order.paid = "refunded";
      log(order, "refund", { amount: refund, status: "succeeded", succeededAt: instant() });
      if (account.merchant) account.used -= cents(refund);
    });
    return [200, show(order, base)];
  }

  function payOrder({ account, body, base, params }) {
    const order = findOrder(account, params[0]);
    check(SCHEMAS.pay, body);
    const { orderId, status, total } = order;
    const token = body.sharedPaymentToken;
    if (tokens.get(token) === orderId) return [200, show(order, base)]; // sent again: never charged twice
    if (status !== "awaiting_payment" || account.merchant) throw new Refusal(409, "order_not_payable", "The order isn't awaiting payment; nothing was charged.", { details: { orderId, status } });
    if (cents(body.total) !== cents(total) || body.total.currency !== total.currency) throw new Refusal(409, "payment_total_mismatch", "The total isn't the order's; nothing was charged.", { details: { orderId, total } });
    if (!show(order, base).payment.tokenRequest) throw new Refusal(409, "payment_method_unavailable", "No token can pay this order.", { details: { orderId, reason: "token_not_offered" } });
    const bad = (reason) => new Refusal(422, "payment_credential_invalid", "The token can't pay this order.", { details: { orderId, reason } });
    if (tokens.has(token)) throw bad("used");
    if (token.startsWith("spt_expired")) throw bad("expired");
    if (!token.startsWith("spt_")) throw bad("not_found");
    if (token.startsWith("spt_declined")) throw new Refusal(402, "payment_declined", "The card was declined.", { details: { orderId, declineCode: "generic_decline" } });
    if (token.startsWith("spt_verify")) throw new Refusal(402, "payment_action_required", "The card needs a verification; pay by the payment link.", { details: { orderId } });
    tokens.set(token, orderId);
    book(order);
    return [200, show(order, base)];
  }

  // ---- hotels ----

  const metres = (a, b) => Math.round(Math.hypot((a.lat - b.lat) * 111_000, (a.lng - b.lng) * 91_000));
  const words = (value) => value.toLowerCase().split(/[^\p{L}\d]+/u).filter(Boolean);

  function resolve(destination) {
    if (!destination) return { answer: null };
    const { kind, name, countryCode, placeId, location, radiusMeters } = destination;
    const lost = (details) => new Refusal(422, "destination_not_found", "No such destination.", { details });
    const around = (center, place, basis) => ({ scope: "radius", center: { location: center, place, basis }, radiusMeters: radiusMeters ?? 8000, radiusSource: radiusMeters ? "requested" : "default" });
    if (kind === "point") return { center: location, radius: radiusMeters ?? 8000, answer: { kind: "point", ...around(location, null, "point") } };
    const { placeId: kyoto, name: kyotoName, location: center } = KYOTO;
    if (kind === "country") {
      if (countryCode !== "JP") return { nothing: true, answer: { kind: "place", place: { ...KYOTO, placeId: `plc_${countryCode}`, name: countryCode, kind: "country", cityLike: null, population: null, countryCode }, resolution: "by_country_code", otherMatches: 0, scope: "area", center: { location: center, place: null, basis: "capital" }, radiusMeters: null, radiusSource: null } };
      return { answer: { kind: "place", place: { ...KYOTO, placeId: "plc_japan", name: "Japan", kind: "country", cityLike: null, population: null }, resolution: "by_country_code", otherMatches: 0, scope: "area", center: { location: center, place: null, basis: "capital" }, radiusMeters: null, radiusSource: null } };
    }
    if (kind === "place_name" && name.trim().toLowerCase() === "springfield" && countryCode === "US")
      throw new Refusal(422, "destination_ambiguous", "Several places carry the name.", { details: { name, countryCode, candidates: SPRINGFIELDS.map((place) => ({ ...place, hotels: 0 })), candidatesTotal: 2, nameAsText: 0 } });
    if (kind === "place_name" && !(name.trim().toLowerCase() === "kyoto" && countryCode === "JP")) throw lost({ reason: "no_match", name, countryCode, nameAsText: null });
    const springfield = SPRINGFIELDS.find((place) => place.placeId === placeId);
    if (kind !== "place_name" && placeId !== kyoto && !springfield) throw lost({ reason: "unknown_id", placeId });
    if (kind === "locality") throw lost({ reason: "not_a_locality", placeId, locality: null, localityTotal: null });
    const place = springfield ?? KYOTO;
    const answer = { kind: "place", place, resolution: kind === "place" ? "by_id" : "only_match", otherMatches: 0, ...around(place.location, { placeId: place.placeId, name: place.name ?? kyotoName, localName: null }, "seat") };
    return { center: place.location, radius: answer.radiusMeters, nothing: Boolean(springfield), answer };
  }

  function search({ account, body }) {
    check(SCHEMAS.search, body);
    let { cursor, limit = 20, ...input } = body;
    let from = 0;
    if (cursor !== undefined) {
      if (Object.keys(input).length) throw invalid(`/${Object.keys(input)[0]}`, "can't be sent with a cursor");
      const page = cursors.get(cursor);
      if (!page || page.key !== account.key) throw new Refusal(400, "cursor_invalid", "Start again from the first page.", { details: { reason: page ? "mismatch" : "malformed" } });
      ({ input, from } = page);
    }
    const { destination, text: wanted, stay = null, pricing = "indicative", filters = {}, sort = destination?.kind === "country" || !destination ? "relevance" : "distance" } = input;
    if (!destination && !wanted) throw invalid("", "needs a destination, text, or both");
    const currency = checkCurrency(account, input.currency);
    const nights = stay && checkStay(stay);
    const most = filters.price?.maxPerRoomNight;
    const byPrice = sort.startsWith("price") || most;
    if (byPrice && (!stay || pricing === "none")) throw invalid(most ? "/filters/price" : "/sort", "needs a stay and prices");
    if (most && most.currency !== currency) throw invalid("/filters/price/maxPerRoomNight/currency", "must be the search's currency");
    const { center, radius, nothing, answer } = resolve(destination);
    const priced = stay && pricing === "indicative";
    const night = (hotel) => Math.round(hotel.price * 0.9 * rate(account, currency));
    const { stars = {}, amenities = [] } = filters;
    const matches = HOTELS.filter(
      (hotel) =>
        !nothing &&
        (!center || metres(center, hotel.location) <= radius) &&
        (!wanted || words(wanted).every((word) => words(`${hotel.name} Kyoto`).includes(word))) &&
        hotel.stars >= (stars.min ?? 0) &&
        hotel.stars <= (stars.max ?? 5) &&
        amenities.every((code) => hotel.amenities.includes(code)) &&
        (!most || night(hotel) <= cents(most)),
    );
    const orders = { distance: (a, b) => (center ? metres(center, a.location) - metres(center, b.location) : 0), relevance: () => 0, stars_desc: (a, b) => b.stars - a.stars, price_asc: (a, b) => a.price - b.price, price_desc: (a, b) => b.price - a.price };
    matches.sort(orders[sort]);
    let nextCursor = null;
    if (from + limit < matches.length) cursors.set((nextCursor = id("c")), { key: account.key, input, from: from + limit });
    const shown = matches.slice(from, from + limit);
    return [
      200,
      {
        destination: answer,
        text: wanted ?? null,
        stay,
        pricing: { mode: pricing, covers: priced ? (byPrice ? "pool" : "page") : null, status: priced ? "ok" : null },
        sort,
        coverage: { matched: matches.length, priced: priced ? shown.length : null, withPrice: priced ? shown.length : null, poolRadiusMeters: null, excludedNoPrice: null, excludedNoFacilityData: amenities.length ? 0 : null, withinMaxRadius: null, textAnywhere: null, localities: null, nameAsText: null },
        currencyHint: null,
        data: shown.map((hotel) => ({
          ...facts(hotel),
          distanceMeters: center ? metres(center, hotel.location) : null,
          indicativePrice: priced ? { fromPerRoomNight: money(night(hotel), currency), fromPerRoomStay: money(night(hotel) * nights, currency) } : null,
          photo: null,
        })),
        nextCursor,
        notes: amenities.length ? [{ code: "amenities_listed_only", message: "Amenity filters match hotels that list the amenity; not listed is not absent." }] : [],
      },
    ];
  }

  const facts = ({ hotelId, name, stars, location }) => ({ hotelId, name, localName: null, stars, address: { line: text("1 Test Street"), countryCode: "JP", region: null }, location, timeZone: "Asia/Tokyo" });

  function getHotel({ params, query }) {
    const hotel = HOTELS.find(({ hotelId }) => hotelId === params[0]);
    if (!hotel) throw notFound("hotel");
    if (query.include !== undefined && query.include !== "roomTypes") throw invalid("/query/include", "must be roomTypes");
    return [
      200,
      {
        ...facts(hotel),
        bookable: true,
        description: text(`A test hotel. ${hotel.name}: the name says what it does with a booking.`),
        photos: null,
        checkInTimes: { from: "15:00", until: "23:00" },
        checkOutTimes: { from: null, until: "11:00" },
        policies: null,
        amenities: hotel.amenities.map((code) => ({ code, name: text(code === "wifi" ? "Free Wi-Fi" : "Parking") })),
        breakfastServed: true,
        deposit: { required: false, amount: null },
        contact: { phone: null, website: null },
        ...(query.include && { roomTypes: [{ name: text("Standard Double Room"), beds: text("1 double bed"), areaSqm: { min: 18, max: 18 }, maxOccupancy: 2, window: "yes" }] }),
      },
    ];
  }

  function getOffers({ account, body }) {
    check(SCHEMAS.offers, body);
    const { hotelIds, stay, filters = {}, roomTypeIds, limitPerHotel = null } = body;
    if (roomTypeIds && hotelIds.length > 1) throw invalid("/roomTypeIds", "needs one hotel");
    const currency = checkCurrency(account, body.currency);
    const nights = checkStay(stay);
    const hotels = [];
    const unavailable = [];
    for (const hotelId of new Set(hotelIds)) {
      const hotel = HOTELS.find((one) => one.hotelId === hotelId);
      if (!hotel) {
        unavailable.push({ hotelId, reason: "not_found", omitted: null, roomTypes: hotelIds.length === 1 ? [] : null });
        continue;
      }
      const all = offersOf(hotel, stay, nights, account, currency);
      const wanted = all.filter((offer) => !(filters.requireBreakfast && !offer.meals.included.length) && !(filters.requireFreeCancellation && offer.cancellation.status !== "free"));
      const named = wanted.filter((offer) => !roomTypeIds || roomTypeIds.includes(offer.roomTypeId));
      const shown = named.slice(0, limitPerHotel ?? 15);
      const omitted = { byNationality: 0, byFilters: all.length - wanted.length, dominated: 0, unreadable: 0, byLimit: named.length - shown.length, byCallLimit: 0, byRoomTypes: wanted.length - named.length };
      const roomTypes = hotelIds.length > 1 ? null : wanted.length ? [{ roomTypeId: hotel.roomTypeId, roomType: wanted[0].roomType, fromTotal: wanted[0].total, offerCount: wanted.length, photos: null }] : [];
      if (shown.length) hotels.push({ hotelId, name: hotel.name, localName: null, offers: shown, roomTypes, omitted });
      else unavailable.push({ hotelId, reason: "no_matching_offers", omitted, roomTypes });
    }
    return [200, { stay, limitPerHotel, hotels, unavailable }];
  }

  function listOrders({ account, query, base }) {
    const limit = Number(query.limit ?? 20);
    if (!Number.isInteger(limit) || limit < 1 || limit > 25) throw invalid("/query/limit", "must be from 1 to 25");
    const all = [...account.orders.values()].reverse();
    let from = 0;
    if (query.cursor !== undefined) {
      const after = cursors.get(query.cursor);
      if (!after || after.key !== account.key || !after.orderId) throw new Refusal(400, "cursor_invalid", "Start again from the first page.", { details: { reason: after ? "mismatch" : "malformed" } });
      from = all.findIndex(({ orderId }) => orderId === after.orderId) + 1;
    }
    const page = all.slice(from, from + limit);
    let nextCursor = null;
    if (from + limit < all.length) cursors.set((nextCursor = id("c")), { key: account.key, orderId: page.at(-1).orderId });
    return [200, { data: page.map((order) => show(order, base, false)), nextCursor }];
  }

  function me({ account }) {
    const credit = { limit: money(creditCents), used: money(Math.max(0, account.used)), available: money(Math.max(0, creditCents - account.used)) };
    return [200, { userId: account.userId, email: "test@example.com", name: "Test Account", tier: account.merchant ? "merchant" : "standard", merchant: account.merchant ? { status: account.suspended ? "suspended" : "active", credit } : null }];
  }

  const routes = [
    ["GET", /^\/v1\/me$/, me],
    ["POST", /^\/v1\/hotels\/search$/, search, "hotels_search"],
    ["POST", /^\/v1\/hotels\/offers$/, getOffers, "hotels_offers"],
    ["GET", /^\/v1\/hotels\/([^/]+)$/, getHotel, "hotels_read"],
    ["POST", /^\/v1\/orders$/, createOrder, "orders_create"],
    ["GET", /^\/v1\/orders$/, listOrders, "orders_read"],
    ["GET", /^\/v1\/orders\/([^/]+)$/, ({ account, params, base }) => [200, show(findOrder(account, params[0]), base)], "orders_read"],
    ["POST", /^\/v1\/orders\/([^/]+)\/cancel$/, cancelOrder, "orders_cancel"],
    ["POST", /^\/v1\/orders\/([^/]+)\/pay$/, payOrder, "orders_pay"],
  ];

  /** The page behind payment.url, with a button in place of a card form. */
  function payPage(url, method) {
    const orderId = url.pathname.slice("/pay/".length);
    const order = [...accounts.values()].map(({ orders }) => orders.get(orderId)).find(Boolean);
    if (!order || order.secret !== url.searchParams.get("s")) return [404, "<h1>No such order</h1>"];
    expire(order);
    if (method === "POST" && order.status === "awaiting_payment") book(order);
    const { hotel, total, status, reference } = order;
    const button = status === "awaiting_payment" ? `<form method="post"><button>Pay ${total.amount} ${total.currency} (test, no money moves)</button></form>` : "";
    return [200, `<h1>${escape(hotel.name)}</h1><p>${reference}: <b>${status}</b></p>${button}`];
  }

  async function handle(request, response) {
    const base = `http://${request.headers.host}`;
    const url = new URL(request.url, "http://localhost");
    if (url.pathname.startsWith("/pay/")) {
      const [status, html] = payPage(url, request.method);
      return response.writeHead(status, { "content-type": "text/html; charset=utf-8" }).end(`<!doctype html><html lang="en"><meta charset="utf-8"><title>Fortrip sandbox payment</title>${html}</html>`);
    }
    const headers = { "content-type": "application/json", "request-id": id("req") };
    const send = (status, body) => response.writeHead(status, headers).end(JSON.stringify(body));
    try {
      let raw = "";
      for await (const part of request.setEncoding("utf8")) raw += part;
      const here = routes.filter(([, path]) => path.test(url.pathname));
      if (!here.length) throw notFound("endpoint in this sandbox");
      const [method, path, run, limit] = here.find(([name]) => name === request.method) ?? [];
      if (!method) throw invalid("", "Wrong method.", 405, { allow: here.map(([name]) => name).join(", ") });
      const account = signIn(request);
      if (limit) count(account, limit, headers);
      let body;
      if (method === "POST") {
        try {
          body = JSON.parse(raw);
        } catch {
          throw invalid("", "The body must be JSON.");
        }
      }
      const [status, answer] = run({ account, body, base, headers, params: path.exec(url.pathname).slice(1), query: Object.fromEntries(url.searchParams) });
      if (!status) return request.socket.destroy();
      send(status, answer);
    } catch (error) {
      if (!(error instanceof Refusal)) console.error(error);
      const { status = 500, body = { code: "internal", message: "The sandbox has a bug.", retryable: false }, headers: more } = error instanceof Refusal ? error : {};
      if (body.retryAfterSeconds !== undefined) headers["retry-after"] = body.retryAfterSeconds;
      Object.assign(headers, more);
      send(status, { error: { ...body, requestId: headers["request-id"] } });
    }
  }

  return createServer(handle);
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const port = Number(process.env.PORT ?? 4030);
  const options = { ...(process.env.CONFIRM_MS && { confirmMs: Number(process.env.CONFIRM_MS) }), rateLimits: process.env.RATE_LIMITS !== "0" };
  createSandbox(options).listen(port, "127.0.0.1", () => console.log(`Fortrip sandbox (unofficial) on http://localhost:${port}/v1\n  FORTRIP_TOKEN=ak_test       a standard account\n  FORTRIP_TOKEN=ak_merchant   a merchant account with $1,000 of credit`));
}
