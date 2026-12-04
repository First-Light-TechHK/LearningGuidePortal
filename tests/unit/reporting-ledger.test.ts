import test from "node:test";
import assert from "node:assert/strict";
import { calculateLedger } from "@/modules/reporting/ledger";
const payments = [
 { key: "p1", studentId: "u1", currency: "USD", amountMinor: 1000, successAt: "2026-11-01T00:00:00Z", live: true },
 { key: "p2", studentId: "u1", currency: "USD", amountMinor: 500, successAt: "2026-12-02T00:00:00Z", live: true },
 { key: "p3", studentId: "u2", currency: "HKD", amountMinor: 700, successAt: "2026-12-02T00:00:00Z", live: true },
 { key: "p4", studentId: "u3", currency: "USD", amountMinor: 900, successAt: "2026-12-02T00:00:00Z", live: false },
];
const refunds = [{ key: "r1", currency: "USD", amountMinor: 800, successAt: "2026-12-02T01:00:00Z", live: true }];
test("uses payment and refund success dates, original currency, and first payment across all time", () => {
 const result = calculateLedger([...payments, payments[1]], [...refunds, refunds[0]], "USD", 1, new Date("2026-12-03T03:00:00Z"));
 assert.equal(result.paidOrders, 1); assert.equal(result.netCollectedMinor, -300);
 assert.equal(result.newPayingStudents, 1);
 assert.deepEqual(result.daily, [{ date: "2026-12-02", paidOrders: 1, netCollectedMinor: -300, paying: 1 }]);
});
test("rejects contradictory copies of the same verified transaction", () => {
 assert.throws(() => calculateLedger([payments[1], { ...payments[1], amountMinor: 7 }], [], "USD", 1, new Date("2026-12-03T03:00:00Z")));
});
