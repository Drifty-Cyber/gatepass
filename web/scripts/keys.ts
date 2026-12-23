import { generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";

// Prints new secrets once, to this terminal only. Nothing is written to disk.
const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
const jwk = { ...privateKey.export({ format: "jwk" }), kid: randomUUID(), alg: "ES256", use: "sig", key_ops: ["sign", "verify"] };

console.log(`APP_KEY=${randomBytes(32).toString("base64")}`);
console.log(`CRON_SECRET=${randomBytes(32).toString("base64url")}`);
console.log(`SUPABASE_JWT_SIGNING_KEY=${JSON.stringify(jwk)}`);
