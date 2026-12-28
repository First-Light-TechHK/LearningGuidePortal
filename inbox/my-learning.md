---
id: my-learning
kind: prd
readiness: ready
source:
  repo: LibertychaserUS/LearningGuidePortal
  path: docs/phase1/source-prd/My_Learning_PRD_v1.0_0814.docx
  ref: 6d8934e5811e371554a94aa47b2f56c40bf0cbd3
packages:
  - modules/my-learning
  - app/[locale]/account
locale: en-GB
---

# Intent

My Learning shows started courses and retains per-mode resume positions.

# In scope

- ML-FR-004 Course cards on the My Learning overview.
- ML-FR-007 Unique Learning Point opens and independent resume positions. The 2026-11-11 Lesson completion revision retired Course percentages.

# Out of scope

- Payment (see `inbox/payment.md`).
- Login page itself (see `inbox/login.md`). Session gate is AUTH-06.

# User cases

1. A signed-in user opens My Learning and sees their own progress, not someone else's.

# Notes

Excerpt only. Do not vendor the docx. Suite is active. Ids come from existing unit tests, not a second numbering system. HTTP I/O for the signed-out leaf, post-purchase overview, and expired entitlement lives in `tests/io/my-learning.test.ts`.
Mode and access checks use `tests/io/course-mode-position.test.ts`.
