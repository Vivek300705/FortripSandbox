import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { createSandbox } from "./index.js";

const day = (n) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);
const stay = { checkIn: day(30), checkOut: day(32), rooms: [{ adults: 2, childrenAges: [] }] };
const contact = { name: "Ana Li", email: "ana@example.com", phone: "+65 9123 4567" };
const kyoto = { kind: "place_name", name: "Kyoto", countryCode: "JP" };

/** Starts a sandbox and gives a function that calls it. */
async function sandbox(t, options) {
  const server = createSandbox({ confirmMs: 40, ...options });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (path, body, key = "ak_test") => {
    const response = await fetch(`${base}/v1${path}`, { method: body ? "POST" : "GET", headers: { authorization: `Bearer ${key}` }, body: body && JSON.stringify(body) });
    const answer = await response.json();
    globalThis.checkAnswer?.(body ? "post" : "get", path, response.status, answer);
    return { status: response.status, ...answer, headers: response.headers, http: response.status };
  };
  call.offer = async (name, { key, offer = 0, dates = stay } = {}) => {
    const { data } = await call("/hotels/search", { destination: kyoto, text: name, stay: dates }, key);
    return (await call("/hotels/offers", { hotelIds: [data[0].hotelId], stay: dates }, key)).hotels[0].offers[offer];
  };
  call.order = ({ offerId }, key, extra) => call("/orders", { items: [{ offerId, hotel: { rooms: [{ guests: [{ firstName: "Ana", lastName: "Li" }] }] } }], contact, ...extra }, key);
  call.pay = (order, sharedPaymentToken = "spt_ok") => call(`/orders/${order.orderId}/pay`, { sharedPaymentToken, total: order.total });
  call.cancel = (order, expectedStatus = order.status, maximumPenalty = order.cancel.penalty, key) => call(`/orders/${order.orderId}/cancel`, { expectedStatus, maximumPenalty }, key);
  return call;
}
const refused = (answer, status, code, details) => {
  assert.equal(answer.status, status);
  assert.equal(answer.error.code, code);
  if (details) for (const [key, value] of Object.entries(details)) assert.deepEqual(answer.error.details[key], value);
};

test("the read-only quickstart: account, search, hotel, offers", async (t) => {
  const call = await sandbox(t);
  assert.equal((await call("/me")).tier, "standard");
  const found = await call("/hotels/search", { destination: kyoto, stay, limit: 3 });
  assert.equal(found.data.length, 3);
  assert.ok(found.nextCursor);
  const next = await call("/hotels/search", { cursor: found.nextCursor, limit: 3 });
  assert.equal(next.data.length, 3);
  assert.notEqual(next.data[0].hotelId, found.data[0].hotelId);
  assert.equal((await call(`/hotels/${found.data[0].hotelId}?include=roomTypes`)).roomTypes.length, 1);
  const { hotels, unavailable } = await call("/hotels/offers", { hotelIds: [found.data[0].hotelId, "htl_none"], stay, filters: { requireBreakfast: true } });
  assert.deepEqual([hotels[0].offers.length, hotels[0].omitted.byFilters, unavailable[0].reason], [1, 2, "not_found"]);
  assert.ok(found.headers.get("request-id"));
});

test("an order is paid with a token, then cancelled and refunded", async (t) => {
  const call = await sandbox(t);
  const order = await call.order(await call.offer("Always Confirms", { offer: 1 }));
  assert.deepEqual([order.http, order.status], [201, "awaiting_payment"]);
  assert.equal(order.payment.tokenRequest.usageLimits.max_amount, 12000);
  const paid = await call.pay(order);
  assert.deepEqual([paid.status, paid.payment.status, paid.payment.url], ["confirmed", "paid", null]);
  assert.ok(paid.items[0].hotel.confirmationNumber);
  const again = await call.pay(order);
  assert.equal(again.history.filter(({ type }) => type === "paid").length, 1);
  assert.deepEqual(paid.cancel, { blockedBy: null, penalty: { amount: "0.00", currency: "USD" }, refund: order.total });
  assert.equal((await call.cancel(paid)).status, "cancelling");
  await sleep(80);
  const done = await call(`/orders/${order.orderId}`);
  assert.deepEqual([done.status, done.payment.status, done.cancelled.refund], ["cancelled", "refunded", order.total]);
  assert.equal((await call.cancel(paid)).status, "cancelled");
});

test("the same order sent again gives the same order, other details are refused", async (t) => {
  const call = await sandbox(t);
  const offer = await call.offer("Always Confirms");
  const first = await call.order(offer);
  const again = await call.order(offer, "ak_test", { contact: { name: " Ana  Li", email: "ANA@example.com", phone: "+6591234567" } });
  assert.deepEqual([again.orderId, again.headers.get("idempotent-replayed")], [first.orderId, "true"]);
  refused(await call.order(offer, "ak_test", { contact: { ...contact, name: "Bo Li" } }), 409, "offer_already_ordered", { orderId: first.orderId });
});

test("the connection breaks after the order is made, and sending it again finds it", async (t) => {
  const call = await sandbox(t);
  const offer = await call.offer("Answer Gets Lost");
  await assert.rejects(call.order(offer), TypeError);
  const order = await call.order(offer);
  assert.equal(order.headers.get("idempotent-replayed"), "true");
  assert.equal((await call("/orders")).data.length, 1);
});

test("the price goes up: 409 with the new offer, which can be ordered", async (t) => {
  const call = await sandbox(t);
  const offer = await call.offer("Price Goes Up");
  const { error } = await call.order(offer);
  assert.equal(error.code, "offer_changed");
  assert.deepEqual([error.details.changes[0].previous, error.details.changes[0].worse], [offer.total, true]);
  const order = await call.order(error.details.offer);
  assert.deepEqual([order.status, order.total], ["awaiting_payment", error.details.changes[0].current]);
});

test("the other hotels do what their names say", async (t) => {
  const call = await sandbox(t);
  refused(await call.order(await call.offer("Sells Out")), 422, "offer_unavailable", { reason: "sold_out" });

  const failed = await call.pay(await call.order(await call.offer("Cannot Confirm")));
  assert.deepEqual([failed.status, failed.payment.status, failed.failure], ["failed", "released", { reason: "rate_unavailable" }]);
  assert.equal((await call.pay(await call.order(await call.offer("Needs Attention")), "spt_2")).status, "needs_attention");

  const slow = await call.pay(await call.order(await call.offer("Slow To Confirm")), "spt_3");
  assert.deepEqual([slow.status, slow.payment.status], ["confirming", "authorized"]);
  refused(await call.cancel(slow, "confirmed", slow.total), 409, "order_not_cancellable", { status: "confirming" });
  await sleep(80);
  assert.equal((await call(`/orders/${slow.orderId}`)).status, "confirmed");

  const kept = await call.pay(await call.order(await call.offer("Refuses Cancellation")), "spt_4");
  await call.cancel(kept);
  await sleep(80);
  const after = await call(`/orders/${kept.orderId}`);
  assert.deepEqual([after.status, after.cancel.blockedBy], ["confirmed", "cancellation_refused"]);
  refused(await call.cancel(kept), 409, "order_not_cancellable");
});

test("a cancellation never keeps more than was agreed to", async (t) => {
  const call = await sandbox(t);
  const paid = await call.pay(await call.order(await call.offer("Always Confirms"))); // the cheapest offer is non-refundable
  assert.deepEqual(paid.cancel.penalty, paid.total);
  refused(await call.cancel(paid, "confirmed", { amount: "0", currency: "USD" }), 409, "cancellation_changed", { cancel: paid.cancel });
  refused(await call.cancel(paid, "awaiting_payment"), 409, "cancellation_changed", { status: "confirmed" });
  await call.cancel(paid);
  await sleep(80);
  assert.equal((await call(`/orders/${paid.orderId}`)).payment.status, "paid");
});

test("an unpaid order is closed for nothing, or expires", async (t) => {
  const call = await sandbox(t, { payMs: 60 });
  const [one, two] = [await call.order(await call.offer("Always Confirms")), await call.order(await call.offer("Slow To Confirm"))];
  assert.equal(one.payment.tokenRequest, null); // less than 15 minutes left
  assert.equal((await call.cancel(one)).status, "closed");
  await sleep(80);
  assert.equal((await call(`/orders/${two.orderId}`)).status, "expired");
  refused(await call.pay(two), 409, "order_not_payable", { status: "expired" });
});

test("payment tokens are refused as documented, and charge nothing", async (t) => {
  const call = await sandbox(t);
  const order = await call.order(await call.offer("Always Confirms"));
  refused(await call(`/orders/${order.orderId}/pay`, { sharedPaymentToken: "spt_ok", total: { amount: "1.00", currency: "USD" } }), 409, "payment_total_mismatch", { total: order.total });
  refused(await call.pay(order, "spt_declined"), 402, "payment_declined");
  refused(await call.pay(order, "spt_verify"), 402, "payment_action_required");
  refused(await call.pay(order, "spt_expired"), 422, "payment_credential_invalid", { reason: "expired" });
  assert.equal((await call(`/orders/${order.orderId}`)).status, "awaiting_payment");
  assert.equal((await call.pay(order)).status, "confirmed");
  refused(await call.pay(await call.order(await call.offer("Slow To Confirm"))), 422, "payment_credential_invalid", { reason: "used" });
  const dear = await call.order(await call.offer("Too Dear"));
  assert.equal(dear.payment.tokenRequest, null);
  refused(await call.pay(dear, "spt_new"), 409, "payment_method_unavailable", { reason: "token_not_offered" });
});

test("the payment page pays the order, only with its own link", async (t) => {
  const call = await sandbox(t);
  const order = await call.order(await call.offer("Always Confirms"));
  assert.match(await (await fetch(order.payment.url)).text(), /<button>Pay /);
  assert.equal((await fetch(order.payment.url.replace(/s=.*/, "s=x"), { method: "POST" })).status, 404);
  await fetch(order.payment.url, { method: "POST" });
  assert.equal((await call(`/orders/${order.orderId}`)).status, "confirmed");
});

test("a merchant key books on credit at once", async (t) => {
  const call = await sandbox(t, { creditCents: 20_000 });
  const key = "ak_merchant";
  const available = async () => (await call("/me", undefined, key)).merchant.credit.available.amount;
  const order = await call.order(await call.offer("Always Confirms", { key, offer: 1 }), key);
  assert.deepEqual([order.status, order.billing, order.payment], ["confirmed", "merchant", { status: "paid", url: null, expiresAt: null, tokenRequest: null }]);
  assert.equal(order.total.amount, "108.00");
  assert.equal(await available(), "92.00");
  refused(await call.order(await call.offer("Always Confirms", { key }), key), 402, "credit_unavailable", { orderId: null, reason: "limit_reached", available: { amount: "92.00", currency: "USD" } });
  await call.cancel(order, "confirmed", order.cancel.penalty, key);
  await sleep(80);
  assert.equal(await available(), "200.00");
  await call.order(await call.offer("Cannot Confirm", { key }), key);
  assert.equal(await available(), "200.00");
  refused(await call.order(await call.offer("Always Confirms"), key), 422, "offer_unavailable", { reason: "refused" });
  refused(await call.order(await call.offer("Always Confirms", { key: "ak_merchant_suspended" }), "ak_merchant_suspended"), 402, "credit_unavailable", { reason: "account_suspended" });
  refused(await call(`/orders/${order.orderId}`), 404, "not_found");
});

test("bad requests name the field", async (t) => {
  const call = await sandbox(t);
  const pointer = async (path, body) => (await call(path, body)).error.pointer;
  const offer = { hotelIds: ["htl_test1"], stay };
  assert.equal(await pointer("/hotels/offers", { ...offer, hotelIds: [] }), "/hotelIds");
  assert.equal(await pointer("/hotels/offers", { ...offer, stay: { ...stay, checkIn: "2027-02-31" } }), "/stay/checkIn");
  assert.equal(await pointer("/hotels/offers", { ...offer, extra: 1 }), "/extra");
  assert.equal(await pointer("/hotels/search", { destination: { kind: "town" } }), "/destination/kind");
  assert.equal(await pointer("/hotels/search", { destination: kyoto, sort: "price_asc" }), "/sort");
  const { offerId } = await call.offer("Always Confirms");
  assert.equal(await pointer("/orders", { items: [{ offerId, hotel: { rooms: [{ guests: [{ firstName: "Ana", lastName: "Müller" }] }] } }], contact }), "/items/0/hotel/rooms/0/guests/0/lastName");
  refused(await call("/hotels/offers", { ...offer, stay: { ...stay, checkOut: day(50) } }), 422, "stay_unsupported", { reason: "max_nights", max: 15 });
  refused(await call("/hotels/offers", { ...offer, stay: { ...stay, checkIn: day(-3), checkOut: day(-2) } }), 422, "stay_in_past");
  refused(await call("/hotels/search", { destination: { kind: "place_name", name: "Springfield", countryCode: "US" } }), 422, "destination_ambiguous", { candidatesTotal: 2 });
  refused(await call("/hotels/search", { destination: { kind: "place_name", name: "Atlantis", countryCode: "GR" } }), 422, "destination_not_found", { reason: "no_match" });
  refused(await call("/hotels/search", { cursor: "x" }), 400, "cursor_invalid", { reason: "malformed" });
  refused(await call("/me", undefined, "ak_invalid"), 401, "unauthenticated");
  const wrong = await call("/me", {});
  assert.deepEqual([wrong.status, wrong.headers.get("allow")], [405, "GET"]);
});

test("the eleventh search in a minute is refused with the wait", async (t) => {
  const call = await sandbox(t);
  for (let i = 0; i < 10; i++) assert.ok((await call("/hotels/search", { destination: kyoto })).data);
  const over = await call("/hotels/search", { destination: kyoto });
  refused(over, 429, "rate_limited", { rateLimit: "hotels_search" });
  assert.equal(Number(over.headers.get("retry-after")), over.error.retryAfterSeconds);
  assert.ok((await call("/hotels/search", { destination: kyoto }, "ak_other")).data);
});
