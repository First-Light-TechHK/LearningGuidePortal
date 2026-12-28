# Order Management

Order permissions and learner receipts. Receipt tests use local provider doubles.
Suite is active. Overlay select runs this product_command.

Student and unauthenticated callers cannot list or refund orders. Operator refund + later `invoice.paid` must not revive access; that contract is locked at the service and PostgreSQL level (`tests/unit/refund-then-invoice.test.ts`, `tests/io/postgres/order-persistence.test.ts`) while the operator HTTP hop itself stays specified until an operator seed exists.

Public learner registration always creates a student. The order HTTP fixture has no operator session.

## ORDER-01 Student cannot operate orders


### Functional
- Title: A student session cannot list backoffice orders
- Steps: Register; GET /api/backoffice/orders
- Expected: HTTP 403. Do not weaken this status.


### Negative
- Title: A student cannot refund
- Steps: Register; quote; checkout; demo confirm `complete`; POST /api/backoffice/orders `{ action: "refund" }`
- Expected: HTTP 403. The paid order stays unpaid-from-operator; student 403 is not a refund.


### Edge
- Title: Unauthenticated orders list
- Steps: GET /api/backoffice/orders with no cookie
- Expected: HTTP 403 `{ ok: false }` and Course Manager/Operator error
- Title: Unauthenticated refund is not an operator hop
- Steps: POST /api/backoffice/orders `{ action: "refund" }` with no cookie
- Expected: HTTP 403
## ORDER-02 Refund revive


### Functional
- Title: Operator refund then later invoice.paid must not revive
- Steps: Specified HTTP. Service lock: `tests/unit/refund-then-invoice.test.ts` and `tests/io/postgres/order-persistence.test.ts` refund then `applyVerifiedStripeEvent` invoice.paid
- Expected: Entitlement stays false after the invoice; the renewal order is still recorded (money fact, no revival). HTTP still not executable: no operator seed; register stays student; `BACKOFFICE_OPERATOR_EMAIL` does not grant `role=operator`


### Negative
- Title: Student refund is not the operator hop
- Steps: Same as ORDER-01 negative
- Expected: HTTP 403. This does not prove ORDER-02 revive; it only proves the student cannot start the refund


### Edge
- Title: Operator refund HTTP is blocked
- Steps: The order fixture uses public learner registration and has no privileged operator session
- Expected: Specified / blocked until an operator seed exists. Do not weaken student 403 to invent an operator path
- Title: Refund racing a renewal invoice converges to revoked
- Steps: Two worker processes with independent working directories refund the paid order and deliver the renewal `invoice.paid` against PostgreSQL, then a follow-up renewal
- Expected: In every interleaving the end state is a refunded order, a non-active subscription and a revoked entitlement; each delivery is recorded once; no revival; INV-one-charge

## ORDER-03 Original order receipt

### Functional
- Title: The order owner can view the original paid receipt
- Steps: Request a paid upgrade or historical Checkout receipt in `tests/io/upgrade-receipt.test.ts`.
- Expected: HTTP 302 points to the verified original invoice or charge. The historical order remains unchanged.

### Negative
- Title: A matching amount alone cannot establish receipt ownership
- Steps: Change the payment references in `tests/io/stripe-receipt-identity.test.ts`. In the route test sign out, change user or change the destination to an untrusted host.
- Expected: Mismatched references yield no receipt. Signed-out access returns 401. Other users and invalid destinations receive no redirect.

### Edge
- Title: Page language selects local messages independently of the hosted receipt
- Steps: Request both supported locales in `tests/io/receipt-locale.test.ts`, including a provider failure.
- Expected: Demo HTML and error text follow the page locale. The provider URL is preserved. An unavailable provider returns 503.
