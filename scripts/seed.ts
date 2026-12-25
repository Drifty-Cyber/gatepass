import nextEnv from "@next/env";
import { randomBytes } from "node:crypto";

/** Demo data for a local database. The organiser gets a random password, printed once. */
nextEnv.loadEnvConfig(process.cwd(), true);
const { hostname } = new URL(process.env.DATABASE_URL ?? "");
if (!["localhost", "127.0.0.1", "[::1]"].includes(hostname)) throw new Error("Refusing to seed demo data anywhere but a local database.");

const { hashPassword } = await import("@/server/auth/password");
const { closeDb, T, transaction } = await import("@/server/db/client");
const { sql } = await import("@/server/db/sql");

const password = randomBytes(12).toString("base64url");
const hash = await hashPassword(password);

await transaction(async (tx) => {
  const user = await tx.row<{ id: number }>(sql`
    INSERT INTO ${T.users} (name, email, email_verified_at, password) VALUES ('Demo Organiser', 'organiser@gatepass.test', now(), ${hash})
    ON CONFLICT (email) DO UPDATE SET password = excluded.password RETURNING id`);
  const event = await tx.row<{ id: number }>(sql`
    INSERT INTO ${T.events} (organiser_id, slug, title, description, venue_name, venue_address, starts_at, ends_at, status, published_at)
    VALUES (${user!.id}, 'lagos-tech-fest-demo', 'Lagos Tech Fest', ${"A day of talks, demos and networking for builders across Lagos.\n\nDoors open at 3pm."},
      'Landmark Centre', 'Water Corporation Drive, Victoria Island, Lagos',
      date_trunc('day', now()) + interval '21 days 15 hours', date_trunc('day', now()) + interval '21 days 22 hours', 'published', now())
    ON CONFLICT (slug) DO NOTHING RETURNING id`);
  if (!event) return;
  await tx.run(sql`
    INSERT INTO ${T.ticket_types} (event_id, name, description, price_kobo, capacity, sort_order) VALUES
      (${event.id}, 'Community', 'Free entry for students.', 0, 50, 1),
      (${event.id}, 'Regular', NULL, 1000000, 400, 2),
      (${event.id}, 'VIP', 'Front rows and the speakers dinner.', 5000000, 30, 3)`);
});
await closeDb();

console.log(`Demo organiser: organiser@gatepass.test / ${password}`);
console.log("Demo event: /e/lagos-tech-fest-demo");
