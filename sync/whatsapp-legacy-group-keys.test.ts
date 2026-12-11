import assert from "node:assert/strict";
import test from "node:test";
import { makeCompatibleWhatsAppSignalRepository } from "./whatsapp-legacy-group-keys";
const logger: any = { level: "silent", trace() {}, debug() {}, info() {}, warn() {}, error() {}, child() { return this; } };
function fixture(saved: Record<string, unknown>) {
  const reads: string[][] = [];
  const auth: any = { creds: {}, keys: {
    get: async (_type: string, ids: string[]) => { reads.push(ids); return Object.fromEntries(ids.filter(id => saved[id]).map(id => [id, saved[id]])); },
    set: async () => { throw Error("A read must not change auth records"); },
  } };
  return { repo: makeCompatibleWhatsAppSignalRepository(auth, logger), reads };
}
test("an existing legacy LID group key remains reachable after upgrading", async () => {
  const { repo, reads } = fixture({ "123@g.us::456::0": { synthetic: true } });
  assert.equal(await repo.hasSenderKey!({ group: "123@g.us", meId: "456@lid" }), true);
  assert.deepEqual(reads, [["123@g.us::456_1::0"], ["123@g.us::456::0"]]);
  repo.close?.();
});
test("a current ratchet always wins over an older saved group key", async () => {
  const { repo, reads } = fixture({ "123@g.us::456_1::0": { synthetic: "current" }, "123@g.us::456::0": { synthetic: "old" } });
  assert.equal(await repo.hasSenderKey!({ group: "123@g.us", meId: "456@lid" }), true);
  assert.equal(reads.length, 1);
  repo.close?.();
});
test("legacy fallback never borrows another group's, device's, or account's key", async () => {
  const { repo } = fixture({ "123@g.us::456::0": { synthetic: true } });
  assert.equal(await repo.hasSenderKey!({ group: "999@g.us", meId: "456@lid" }), false);
  assert.equal(await repo.hasSenderKey!({ group: "123@g.us", meId: "456:2@lid" }), false);
  assert.equal(await repo.hasSenderKey!({ group: "123@g.us", meId: "999@lid" }), false);
  repo.close?.();
  const other = fixture({}).repo;
  assert.equal(await other.hasSenderKey!({ group: "123@g.us", meId: "456@lid" }), false);
  other.close?.();
});
