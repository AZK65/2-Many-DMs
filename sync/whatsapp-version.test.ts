import assert from "node:assert/strict";
import test from "node:test";
import { resolveWhatsAppVersion } from "./whatsapp-version";

test("live WhatsApp revision takes precedence over an outdated repository constant", async () => {
  const result = await resolveWhatsAppVersion(undefined, [async () => ({ version: [2, 3000, 200], isLatest: true }), async () => { throw new Error("must not fetch repository"); }]);
  assert.deepEqual(result, { version: [2, 3000, 200], source: "whatsapp" });
});
test("failed live lookup uses a validated repository revision", async () => {
  const result = await resolveWhatsAppVersion(undefined, [async () => { throw new Error("timeout"); }, async () => ({ version: [2, 3000, 100], isLatest: true })]);
  assert.equal(result.source, "repository");
});
test("a 404 fallback cannot replace the last version that connected successfully", async () => {
  const missing = async () => ({ version: [2, 3000, 1], isLatest: false });
  assert.deepEqual(await resolveWhatsAppVersion([2, 3000, 200], [missing, missing]), { version: [2, 3000, 200], source: "last-working" });
  assert.equal((await resolveWhatsAppVersion(undefined, [missing, missing])).source, "bundled");
});
test("malformed versions cannot reach the socket", async () => {
  const invalid = async () => ({ version: [2, 3000, "bad"], isLatest: true });
  await assert.rejects(resolveWhatsAppVersion(undefined, [invalid, invalid]), /Could not determine/);
});
