---
id: login
kind: prd
readiness: ready
source:
  repo: LibertychaserUS/LearningGuidePortal
  path: docs/phase1/source-prd/Registration_Authentication_PRD_v1.0_0814.docx
  ref: 6d8934e5811e371554a94aa47b2f56c40bf0cbd3
packages:
  - modules/user-registration
  - app/api/auth
locale: en-GB
---

# Intent

Registration and session. Cases are black-box I/O against `/api/auth/*`. The suite is active. Spec I/O is the authority; product red means fix the product.

# In scope

- AUTH-01 Email enumeration.
- AUTH-02 Password-reset leak.
- AUTH-03 PRODUCTION is production.
- AUTH-04 Operator email.
- AUTH-05 Pending overwrite.
- AUTH-06 Session kick.
- AUTH-07 Consent on both public registration routes.

# Out of scope

- Using login as a merge gate.
- Changing LearningGuidePortal Verify.
- Real WeChat QR or production OAuth.
- White-box calls into productStore.

# User cases

1. Email-first sign-in reports address existence. Preserve pending-login parity, resend limits and token confidentiality.
2. Password-reset JSON never includes resetUrl or a raw token.
3. APP_ENV=PRODUCTION does not leak reset URLs or local social sessions.
4. Public registration always creates a student. Operator signup requires both the configured Admin host and an allowed address.
5. A second register for the same email does not take over the first password.
6. A second sign-in or a password change invalidates the previous session.

# Notes

Suite is active. `tests/io/login.test.ts` covers the email-first contract in the integration brief. `tests/io/registration-consent.test.ts` checks consent and Admin registration. AUTH-02 still requires the documented response without reset URLs or tokens. `7f42330` / `ec9e129` add reset confirm, email-binding, and subscription portal leaves under the same AUTH ids.
