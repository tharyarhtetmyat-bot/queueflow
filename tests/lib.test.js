import test from "node:test";
import assert from "node:assert/strict";
import { formatTicket } from "../src/lib/ticket.js";
import { encodeGuestPayload, parseGuestPayload } from "../src/lib/guest.js";
import { toPublicState } from "../src/lib/public-state.js";

test("formatTicket pads and uppercases", () => assert.equal(formatTicket("a", 7), "A-007"));

test("guest payload round-trips with and without a note", () => {
  assert.deepEqual(parseGuestPayload(encodeGuestPayload("Aye", "0912", "")), { name: "Aye", phone: "0912", note: "" });
  assert.deepEqual(parseGuestPayload(encodeGuestPayload("Aye", "0912", "wheelchair")), { name: "Aye", phone: "0912", note: "wheelchair" });
});

test("public state never leaks personal data", () => {
  const full = {
    laneId: "LANE-1", name: "Desk", hostPhone: "1", prefix: "A", avgMins: 4, status: "OPEN", nextNum: 3,
    nowServing: { ticket: "A-001", name: "Secret", phone: "999", clientId: "c_x", recallCount: 1 },
    waiting: [{ ticket: "A-002", name: "Secret", phone: "999", note: "n", clientId: "c_y" }],
    served: [{ ticket: "A-000", name: "Secret" }], skipped: []
  };
  const json = JSON.stringify(toPublicState(full));
  for (const leak of ["Secret", "999", "c_x", "c_y", "\"note\""]) assert.ok(!json.includes(leak), leak);
  assert.equal(toPublicState(full).waiting[0].ticket, "A-002");
});
