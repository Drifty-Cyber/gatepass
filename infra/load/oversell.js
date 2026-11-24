// k6 oversell test: many buyers race for a small number of seats.
//
// Runs inside the Docker network against the API container (FrankenPHP, many
// PHP threads), so requests really overlap. Steps in docs/DEPLOY.md:
//   1. artisan gatepass:load-test prepare --capacity=100  -> SLUG, TICKET_TYPE_ID
//   2. docker compose --profile loadtest run --rm k6
//   3. artisan gatepass:load-test check --slug=...        -> PASS/FAIL from the database
//
// Each buyer sends its own client IP in X-Forwarded-For. The API only honours
// that header from the trusted Docker subnet, which is where k6 runs, so the
// per-IP rate limit treats every virtual buyer as a different person.

import http from "k6/http";
import { check } from "k6";
import { Counter } from "k6/metrics";

const BASE_URL = __ENV.BASE_URL || "http://api:8000";
const SLUG = __ENV.SLUG;
const TICKET_TYPE_ID = Number(__ENV.TICKET_TYPE_ID);
const BUYERS = Number(__ENV.BUYERS || 500);

const reserved = new Counter("seats_reserved");
const soldOut = new Counter("sold_out_answers");
const unexpected = new Counter("unexpected_answers");

export const options = {
  scenarios: {
    on_sale_rush: {
      executor: "shared-iterations",
      vus: Math.min(BUYERS, 200),
      iterations: BUYERS,
      maxDuration: "2m",
    },
  },
  thresholds: {
    // No server errors and no surprises: every answer is "reserved" or "sold out".
    unexpected_answers: ["count==0"],
    http_req_failed: ["rate<0.6"], // 409 sold-out answers count as "failed" in k6
  },
};

export function setup() {
  if (!SLUG || !TICKET_TYPE_ID) {
    throw new Error("Set SLUG and TICKET_TYPE_ID (from gatepass:load-test prepare).");
  }
}

export default function () {
  const id = `${__VU}-${__ITER}`;
  const ip = `10.${(__VU >> 8) & 255}.${__VU & 255}.${__ITER % 250}`;

  const response = http.post(
    `${BASE_URL}/api/v1/events/${SLUG}/orders`,
    JSON.stringify({
      buyer_name: `Load Buyer ${id}`,
      buyer_email: `buyer-${id}-${Date.now()}@load.gatepass.invalid`,
      items: [{ ticket_type_id: TICKET_TYPE_ID, quantity: 1 }],
    }),
    {
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        "Idempotency-Key": `k6-${id}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`,
        "X-Forwarded-For": ip,
      },
      tags: { name: "checkout" },
    },
  );

  if (response.status === 201) {
    reserved.add(1);
  } else if (response.status === 409 && response.json("code") === "sold_out") {
    soldOut.add(1);
  } else {
    unexpected.add(1);
  }

  check(response, { "reserved or sold out": (r) => r.status === 201 || r.status === 409 });
}

export function handleSummary(data) {
  const got = data.metrics.seats_reserved ? data.metrics.seats_reserved.values.count : 0;
  const no = data.metrics.sold_out_answers ? data.metrics.sold_out_answers.values.count : 0;
  const bad = data.metrics.unexpected_answers ? data.metrics.unexpected_answers.values.count : 0;
  const p95 = data.metrics.http_req_duration.values["p(95)"].toFixed(0);

  return {
    stdout: `\nGatepass oversell test\n  buyers: ${BUYERS}\n  seats reserved: ${got}\n  sold out answers: ${no}\n  unexpected answers: ${bad}\n  p95 latency: ${p95} ms\n  Now run: artisan gatepass:load-test check --slug=${SLUG}\n`,
  };
}
