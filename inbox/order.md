---
id: order
kind: prd
readiness: not-ready
source:
  repo: LibertychaserUS/LearningGuidePortal
  path: docs/phase1/source-prd/Order_Management_PRD_v1.0_0814.docx
  ref: 6d8934e5811e371554a94aa47b2f56c40bf0cbd3
packages:
  - modules/order-management
  - modules/payment-management
locale: en-GB
---

# Intent

Backoffice order permissions, refund persistence and learner receipts. The operator refund HTTP path remains separate from the PostgreSQL proof.

# In scope

- ORDER-01 Student and unauthenticated callers cannot list or refund orders.
- ORDER-02 A later `invoice.paid` cannot restore refunded access. Related to PAY-04.
- ORDER-03 The learner receives only the original verified receipt for their own paid order.

# Out of scope

- Using order as a merge gate.
- Hitting production ilovelearningguide.com.
- Changing LearningGuidePortal Verify.
- White-box calls into productStore.
- Inventing an operator register path.

# User cases

1. A student session cannot GET or refund backoffice orders (403).
2. An unauthenticated GET is 403.
3. After an operator refund, a later paid invoice must not restore entitlement.

# Notes

`readiness: not-ready` is a hint only. The command runs `order.test.ts`, three receipt tests with provider doubles and the order persistence proofs.
