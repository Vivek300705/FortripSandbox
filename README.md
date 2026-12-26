# Fortrip hotel sandbox (unofficial sample)

A local stand-in for the hotel part of the [Fortrip API](https://docs.fortrip.ai), so that you can test booking, payment and cancellation without a real stay. No dependencies, Node 18 or later. Built from the public docs by Vivek Kumar Sulaniya. Not affiliated with Fortrip.

```
npx github:Vivek300705/FortripSandbox
```

It listens on `http://localhost:4030/v1`, on this computer only. The key `ak_test` is a standard account and `ak_merchant` a merchant account with $1,000 of credit.

```bash
curl -s http://localhost:4030/v1/hotels/search -H "Authorization: Bearer ak_test" -d '{
  "destination": { "kind": "place_name", "name": "Kyoto", "countryCode": "JP" },
  "text": "Always Confirms",
  "stay": { "checkIn": "2027-06-01", "checkOut": "2027-06-03", "rooms": [{ "adults": 2, "childrenAges": [] }] }
}'
```

## The hotel chooses what happens

All of them are in Kyoto. Search for the name with `text`.

| Hotel | What it does |
| --- | --- |
| Always Confirms Hotel | Confirms at once. |
| Slow To Confirm Inn | Stays `confirming` for 5 seconds (`CONFIRM_MS`). |
| Cannot Confirm Hotel | The order ends as `failed` and the payment is released. |
| Needs Attention Hotel | The order becomes `needs_attention`. |
| Price Goes Up Hotel | Ordering gives a 409 with the new offer, which you can order. |
| Sells Out Hotel | Ordering gives `offer_unavailable`, `sold_out`. |
| Refuses Cancellation Hotel | Takes the booking, and later refuses to cancel it. |
| Answer Gets Lost Hotel | The order is made and the connection breaks. Send the same order again and you get that order, not a second one. |
| Too Dear For A Token Hotel | Costs too much for a payment token, so only the payment page works. |

## Paying

- Open `payment.url` of an order and press the button.
- Or pay with a token: any `spt_...` works once. `spt_declined`, `spt_verify` and `spt_expired` are refused in the documented ways.

The limits per minute are the ones in the docs. `RATE_LIMITS=0` turns them off, and `PORT` changes the port.

## What it doesn't do

- Only hotels, and only Kyoto. Two Springfields are there to test an unclear destination.
- Prices and the exchange rate are made up. Everything is gone after a restart.
- It follows the public docs and their API file. It has not been compared with the live API.

`npm test` runs the tests.
