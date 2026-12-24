# Stripe sandbox configuration and verification

## Shared sandbox webhooks

每次 HTTP 投递查看一条 `payment.webhook` 日志。按验签后的 `eventId`、`eventType` 对照 Stripe Workbench，检查 `sourceEnvironment`、`receiverEnvironment`、`environmentSource`、`decision`、`httpStatus`、`durationMs` 和 `errorCode`。未验签时事件信息为空。来源未知时记录 `unknown_environment`，单独保留实际处理结果。跨站投递仍会显示在各接收端，明确属于其他环境且无本地绑定时返回 200 和 `different_environment`。

本地启动器在校验测试密钥和回环地址后，为 Smoke Checkout、测试 Invoice、Invoice Item 和 Refund 添加 `environment=LOCAL`。连通性探针保留 `app=local_webhook_transport_probe`。旧版主动退款只在订单环境与当前沙盒一致时附加应用名、订单 ID 和环境。Dashboard 人工退款仍按原流程核验。

设置 `STRIPE_SANDBOX=1` 后，服务端从 `APP_ENV` 确定接收环境。DEV 配合 `STORAGE_BACKEND=local` 表示 LOCAL。云端 DEV 对应 www 和裸域。SIT、UAT、SANDBOX 分别对应同名子域。请求 Host、浏览器参数和 Stripe 测试密钥不决定订单归属。每个端点继续使用自己的签名密钥。

新建订阅时写入 Checkout 和 Subscription 的 `metadata.environment`。Invoice 兼容 `parent.subscription_details.metadata` 和旧的 `subscription_details.metadata`。旧数据可通过关联订阅及 Checkout 的原始成功或取消地址识别，校验域名、路径和订单或报价 ID。本地绑定与外部标记冲突时保留错误响应。缺少归属证据时继续走原业务校验，禁止仅凭找不到订单判断为外站。相同环境下的多个本地实例无法用此标记互相区分。

在 Portal 根目录可以离线运行以下 PowerShell 命令。测试使用临时文件、模拟 Stripe 查询和 Stripe SDK 测试签名，无需启动站点或 Stripe CLI。

```powershell
node.exe --max-old-space-size=1000 --import tsx --require ./scripts/register-tsconfig-paths.cjs --test --test-concurrency=1 tests/unit/stripe-webhook-environment.test.ts
```

Windows 上使用工作区规定的内存护栏启动以上命令。检查五个接收环境的过期事件矩阵。归属站点更新订单并记录一次事件，其他站点返回 200 和 `different_environment` 且数据不变。再运行支付集成测试，核对购买、账单、重复投递和升级。

部署后在实际已配置的测试端点验证一次新付款和一次历史事件。以相同事件 ID 分别检查 Checkout 和 Invoice 的投递记录。所属环境返回 200 且仅开通一次，其他接收环境返回 200 和 `different_environment`。重送同一事件时不应新增订单或重复授权。旧的失败记录仍保留在 Workbench 历史中。

## Scope

This configuration uses Stripe test keys. Local development uses local storage; the AWS DEV site uses its existing PostgreSQL and S3 storage. No live Stripe price, live subscription or account-wide Managed Payments setting was changed.

Set these in the ignored `.env.local`:

```dotenv
APP_ENV=DEV
STORAGE_BACKEND=local
PAYMENT_MODE=stripe
STRIPE_SANDBOX=1
NEXT_PUBLIC_APP_URL=http://127.0.0.1:3014
```

Provide the test secret and local Stripe CLI signing secret separately. Never commit either. A Dashboard endpoint secret and a CLI forwarding secret are not interchangeable. The supplied signing secret did not match the local CLI; `.env.local` now contains the verified CLI secret.

## Authoritative test catalogue

| Product | Six months, USD | Twelve months, USD | Lookup key prefix |
| --- | ---: | ---: | --- |
| Everything | 99 | 198 | `lg_everything` |
| European Humanities | 39 | 78 | `lg_europeanhumanities` |
| Chinese Humanities | 39 | 78 | `lg_chinesehumanities` |
| Science | 39 | 78 | `lg_science` |

Lookup keys are opaque. Suffixes such as `_6m` and `_12m` have no billing meaning. The Science `_12m` lookup key was moved from an incorrectly monthly test price to a new annual test price; the incorrect price was archived. Existing subscriptions were not migrated.

`services/stripePrices.ts` validates the Price returned for a lookup key or Price ID. Checkout uses the verified Price ID. The actual interval (`day`, `week`, `month` or `year`) and positive count come from `Price.recurring`. Only LOCAL, DEV, SIT and UAT with `STRIPE_SANDBOX=1` and `livemode=false` allow a different period from the selected tier. The customer SANDBOX, PPE, PROD and unidentified environments retain the original term checks.

For an offline example, map `STRIPE_PRICE_CATE_CHINESE_HUMAN_SIX_MONTHS` to an opaque test reference for `day × 31` or `day × 6`. Keep the six-month label and allowance. Use verified service dates for access and D-30/D-5 reminders. Restoring the original reference changes future quotes only. Existing Stripe subscriptions keep renewing on their own Prices. No shared Sandbox operation is needed for this simulation.

Synchronise all eight plans before starting the local application:

```sh
node --env-file=.env.local --import tsx --require ./scripts/register-tsconfig-paths.cjs scripts/sync-stripe-sandbox.ts
```

The command validates all prices before writing. It upserts the matching local plans and expires old quotes for changed prices. Existing orders, subscriptions and payments retain their history. Unmapped single-course/mobile plans are not offered by the sandbox catalogue; they were not deleted.

## AWS sandbox

The existing Singapore App Runner service uses `PAYMENT_MODE=stripe` and `STRIPE_SANDBOX=1`. Its public origin remains `https://www.ilovelearningguide.com`. Google, WeChat, email verification and storage configuration are preserved.

The test API key and the AWS endpoint's signing secret are stored separately in AWS Secrets Manager. The App Runner instance role has read permission for these two secrets. Never use the local CLI signing secret on AWS.

The dedicated test webhook is `https://www.ilovelearningguide.com/api/payment/webhook`. It receives Checkout completion, asynchronous success/failure, expiry, invoice-paid and invoice-payment-failed events. Stripe's account-wide settings are unchanged.

For an authorised operator with the AWS DEV database environment loaded, catalogue synchronisation is:

```sh
CONFIRM_SANDBOX_CATALOGUE=learning-guide/dev node --import tsx --require ./scripts/register-tsconfig-paths.cjs scripts/sync-stripe-sandbox.ts --cloud
```

The command requires `APP_ENV=DEV`, the exact DEV data prefix, `STRIPE_SANDBOX=1` and a test API key. It validates all eight Stripe prices first, then updates only matching plans and affected outstanding quotes within a PostgreSQL transaction. It does not import local users or replace the cloud dataset. Run during a quiet maintenance period: the existing application's whole-document storage is not a substitute for a fully transactional order database across multiple instances.

DEV (`learning-guide-portal`) publishes from the `dev` branch via GitHub **Deploy DEV**. App Runner `npm start` applies pending `db/data-migrations` before serving. SIT stays a manual `Deploy SIT` dispatch. Direction: [data-migrations.md](data-migrations.md).

## Run locally

The combined launcher keeps the application and CLI on the same in-memory signing secret without changing `.env.local`:

```sh
npm run build
npm run stripe:local
# Run Portal source and the same real listener without using a production build.
npm run stripe:local -- --dev
# Isolated real forwarding probe: expires an unpaid Checkout; no card/charge.
npm run stripe:local -- --smoke
```

To test in the actual local BackOffice, build the BackOffice client and server first, then run `node scripts/local-tutor-feedback.mjs --stripe --dev` from Portal. It starts the BackOffice on its configured local port and runs the current Portal source with a real Stripe CLI listener and the existing local Portal data. Use a verified local learner to start Checkout from Portal and look up the order in BackOffice.

Use `STRIPE_CLI_PATH` when the official Stripe CLI binary is not on PATH, and `STRIPE_LOCAL_PORT` to override 3014. Do not run the normal launcher and smoke probe on the same port simultaneously. The normal launcher uses existing local data; `--smoke` uses disposable data. The listener includes Checkout completion/async success/async failure/expiry, invoice.paid/payment_failed/voided, and customer.subscription.updated/deleted. CLI secrets differ from registered endpoint secrets. The original separate-process approach below requires matching the application's signing secret to the listener secret.

Read-only real upgrade preview: `node --import tsx --require ./scripts/register-tsconfig-paths.cjs scripts/verify-stripe-upgrade-sandbox.ts --created-at=<local subscription creation milliseconds>`. This requires one uniquely matching original Sandbox Category subscription/Checkout and verifies historical metadata without app, canonical Stripe period retention and current Everything Price. It does not charge, modify a subscription or establish that the cloud aggregate contains the same record.

The port override below preserves any existing `.env.local` origin for another developer instance:

```sh
NEXT_DIST_DIR=.next-stripe-sandbox NEXT_PUBLIC_APP_URL=http://127.0.0.1:3014 npm run dev -- --port 3014
```

In a second terminal:

```sh
NEXT_PUBLIC_APP_URL=http://127.0.0.1:3014 node --env-file=.env.local scripts/listen-stripe-sandbox.mjs
```

Keep both processes running. The listener forwards actual Stripe sandbox events to `/api/payment/webhook` and hides its signing secret in terminal output. No public webhook endpoint was created for localhost.

For an isolated production-build check, stop only this sandbox server, run `NEXT_DIST_DIR=.next-stripe-sandbox npm run build`, then replace `dev` with `start` in the command above. This tests the compiled application; it does not enable live payments.

## Sandbox Checkout behaviour

### Assisted payment flow verification

Build the Portal, then run `npm run stripe:local -- --payment-e2e` with the Stripe CLI, Playwright Chromium, a test key, the standard six-month Everything and European Humanities Prices, and the configured six-month upgrade Coupon. Keep the opened browser available and complete each prompted Hosted Checkout with a Stripe test card. The runner binds a separate loopback Portal to a disposable local store and verifies that Stripe CLI delivers each required event with HTTP 200.

- **PAY-01** checks that the initial zero-dollar invoice leaves the three-day trial in place.
- **PAY-02** purchases a Category plan and upgrades it to Everything, checking the original Stripe subscription is canceled.
- **PAY-03** checks that resubmitting a quote returns the same pending Order and Stripe Checkout.
- **PAY-04** checks that a full refund revokes access and a later Stripe invoice leaves it revoked.
- **PAY-05** checks signed event replay, one grant and invalid signature rejection.
- **PAY-06** uses a subscription-linked Sandbox invoice with a declining test payment method and checks the three-day grace boundary.
- **PAY-07** checks that a new paid Stripe invoice preserves cancel-at-period-end.

The runner attempts to expire abandoned sessions, void unpaid test invoices and cancel its test subscriptions at exit. The paid invoice checks use explicit Sandbox invoices, so natural renewal scheduling remains a separate release check. Automated service and Route Handler coverage uses `npm run test:payment` and `npm run test:io`.

For an unattended run of the unpaid Checkout path, use `npm run stripe:local -- --payment-e2e --unpaid-only`. It creates a real Portal Order and test Checkout, verifies that the quote reuses both, then expires the session and checks the signed webhook, replay, canceled Order and lack of access. This path requires the Everything Price and runs without an upgrade Coupon or card submission.

### Checkout rules

- Requires a test API key and rejects live prices and live webhook events.
- Uses standard Checkout in USD for these test sessions. The sandbox account defaults to Managed Payments, which mandates adaptive pricing. Only the sandbox session request disables Managed Payments and adaptive pricing; the account setting is unchanged. Before any live launch, the business must decide its merchant-of-record, currency and tax policy. See [Stripe Managed Payments](https://docs.stripe.com/payments/managed-payments/update-checkout).
- Checks all three LG purchase consents and server-generated quotes before Checkout.
- Uses the LG order ID as the normal-purchase Checkout idempotency key.
- Does not grant access for `payment_status=unpaid`. Grants access after a valid signed paid event and checks the order amount/currency.
- Handles `checkout.session.expired` and `checkout.session.async_payment_failed` without granting access or revoking an already successful purchase.
- A browser return/cancel is not itself proof of payment or session expiry. Closing Checkout can leave it open for retry; LG records cancellation after the session expires. A declined card can likewise be retried while the session remains open.
- Invoice events are marked processed after successful handling, not before. Invoice-ID checks and repeat-safe grace handling support retries. Current Stripe invoice-parent and subscription-item period fields are supported.

## Results, 9 September 2026

| Test | Evidence | Result |
| --- | --- | --- |
| Eight lookup keys | Actual Stripe API reads; all test prices active; correct amounts and billing periods | Passed |
| Hosted payment | LG quote and order -> actual standard Stripe sandbox Checkout -> test card -> LG return | Passed |
| Successful payment update | Stripe session complete/paid, USD 99; signed Checkout and invoice events received with HTTP 200; LG order paid | Passed |
| Course access | Same learner received one active Everything entitlement and a six-month subscription; period ends 9 March 2027 | Passed |
| Abandoned session | A separate USD 39 test session was explicitly expired through Stripe; actual signed expiry event returned HTTP 200 | Passed |
| No unpaid access | Expired order became cancelled; its learner had no entitlements | Passed |
| Focused automated suite | Seven tests covering price errors, unpaid completion, duplicate success, expiry, async failure, late failure, signatures, live events, amount mismatch and invoice retry | Passed; provider event fixtures, not real card failures |
| Regression suite | TypeScript, 12 unit tests and 91 integration tests | Passed |
| Build | Isolated Next.js production build using sandbox configuration | Passed with existing lint warnings |

The successful sandbox subscription remains available for inspection. No real money was charged. Full declined-card, 3-D Secure, renewal, refund, upgrade and trial-lifecycle acceptance is not established by these results.

## AWS verification, 9 September 2026

Application commit: `7c733fc`. App Runner configuration operation `7974f52ee30f43ba8ff989628fac11d5` and source deployment `bd582dc273e941329e739086ef79e60b` both succeeded. The source deployment was necessary: the configuration-only update retained the previous application build. A preliminary attempt on that older build was rejected by Stripe's Managed Payments validation and did not take payment or grant access.

Tests below used the public AWS site, actual Stripe test Checkout, the dedicated HTTPS webhook and the AWS database. Two isolated test accounts were prepared with the application's registration and email-verification functions; these payment tests do not constitute a new acceptance test of email delivery or social login.

| Check | Observed result |
| --- | --- |
| USD 99 Everything purchase | Hosted Checkout accepted the Stripe test card and returned to LG's purchase-complete page. `livemode=false`; payment status `paid`. |
| Persisted order | `order_1788953288226_db989b47` is `paid`, USD 99, with the Stripe subscription and invoice references. |
| Signed webhook processing | `checkout.session.completed` event `evt_1UDjfpLrOEkdi8OVl9CwIngD` and `invoice.paid` event `evt_1UDjfoLrOEkdi8OVXERUvKL3` have persisted processing receipts. |
| Course access | Exactly one active Everything entitlement and one active six-month subscription for the purchasing test account, ending 9 March 2027. |
| Expired USD 39 Checkout | Separate learner and actual Stripe session, explicitly expired through the test API. `order_1788953436143_61f218d8` is `canceled`; no entitlement or subscription exists for that learner. |
| Expiry webhook | `evt_1UDji6LrOEkdi8OVHgpxpp9e` was processed and stored as `checkout.session.expired`. |
| UI regression | All 198 selected Figma property checks passed on the AWS sign-in page across Chromium, Firefox and WebKit. This is not full-site pixel-equivalence certification. |
| Existing configuration | PostgreSQL/S3, Google, WeChat and email remain configured; email verification remains required. No authentication setting was relaxed. |

The site remains DEV with Stripe sandbox payments. These checks establish successful purchase and expired-session behaviour, not full production payment-lifecycle acceptance. Live charging is not enabled.

## Local integration, 10 September 2026

The integration starts from remote `6d8934e` and preserves its sandbox-only Checkout options, catalogue sync scripts, file lock and legacy signed-event handling. New quotes/orders pin Price and Plan snapshots; Checkout validates the pinned Price, and new-order events use `stripeWebhookService.ts`. `stripeLegacyWebhookService.ts` retains compatibility with pre-snapshot orders and subscriptions. Retryable processing errors now return HTTP 500; signature errors return HTTP 400.

The local PostgreSQL transaction/unique-key extension requires migration `009_product_payment_keys.sql` before rollout. The remote manual payment evidence above applies to `7c733fc`, not to this merged version. Re-run deployed webhook, payment and visual smoke checks before release; no cloud deployment or live charge is part of this local merge.
