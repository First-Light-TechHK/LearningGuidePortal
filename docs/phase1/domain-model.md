# Phase 1：数据设计

文本课时书签在现有 Study Record JSON 中可选保存 `textOffset` 和 `lineOffsetPx`。相同排版恢复到保存的行与垂直位置，重新换行时定位到包含原字符的位置。旧书签从已保存的正文块开头恢复。

沙盒购买和升级时，新的购买订阅从成交订单继承可选字段 `stripeEnvironment`。新建的成功和失败续费订单从订阅继承该字段。重试和失败恢复复用已有订单，不覆盖原值。历史记录缺失或来源矛盾时不推断。字段随原 JSON 数据持久化，无需回填或改表。

正金额购买和抵扣升级要求服务端查到 `complete` 且 `paid`。免付款状态只适用于原零金额试用。报价和付款确认分别读取当次 Stripe 数据，禁止跨请求复用已完成的查单结果。升级先在原事务内更新新旧权益并保存取消任务，提交后继续核实并取消原订阅，失败沿用持久化重试。初始发票与已履约订单、关联订阅、当前权益和本次 Stripe 数据完全匹配时可跳过重复 Checkout 核对，发票本身仍独立入账。迟到、证据不全或取消待重试时继续完整核对，身份或金额冲突不得授权。无数据结构变更。

共享 Stripe 测试账户下，首次准备普通购买或升级支付时把服务端环境保存到订单 JSON 的可选字段 `ProductOrder.stripeEnvironment`。新建订阅的 Checkout 和 Subscription 使用相同的 `metadata.environment`。已保存回跳地址的历史请求不补写参数，以便沿用原 Stripe 幂等键。原订阅按比例升级保留原归属。无需迁移数据库或改写历史 Stripe 对象。

Course learning mode and recovery (2026-12-17). `User.courseLearningModeRevisions` holds a separate numeric revision per Course and access context. A missing entry means zero, including records created before this change. Every explicit choice increments the matching revision even when the selected mode is unchanged. The server compares the revision read with the authenticated User against the one inside the write transaction. Preference, revision and any matching Study record update together. Different courses and preview or entitled contexts do not invalidate each other.

Numbered text points carry the published preview boundary per point through previewHtml. Without excerpts the legacy first-point rule applies. The live entitlement still determines full access. On republish, content IDs follow the persistent lesson identity through renumbering. Restoring a historical whole-article bookmark across an H1 split requires a matching previous version, content and an unambiguous anchor in the same lesson and language.

## 待支付订阅订单规则（2026-11-24）

### 支付恢复与币种核验（V1.3）

普通 Checkout 复用原始到期时间，Stripe 默认为 24 小时。升级 Checkout 在原订阅账期结束前预留 10 分钟，剩余不足 40 分钟时不再创建。是否可支付以核实后的 Stripe 状态为准。原订阅已过本地有效期时，仍需核实续费和未结账单。相同产品已收款或处于扣款中时禁止再次下单。

订单的 `checkoutStage` 区分预留、准备、已发起、已关联、明确拒绝与结果未知。只有新流程中确认从未发出的预留或首次请求被明确拒绝时，才允许提前释放。网络超时保留原幂等键和请求摘要。后台分页查找丢失的 Checkout，未查完、证据冲突或已确认付款时不得按未付款关闭。

报价保持原始 USD。实际金额、币种、收款时间和可核实的 Stripe 引用记录在 `reconciliation`。已确认的重复支付不得通过重试补发权益。历史外币支付须核实原 Price 币种选项、同一客户、账单、实收、续费及账期，且确认没有重叠权益。按原账期开通或核实已有全额退款，决议保存在 `historicalResolution`。这两个操作均不向 Stripe 发起资金变更。

适用于同一账户的 Stripe 订阅购买和 Category → Everything 升级。免费试用的 Stripe 支付方式设置沿用独立的试用规则，DEV Demo 模拟付款也沿用原流程。

| 已有待支付订单 | 用户操作或支付事件 | 系统处理 |
|---|---|---|
| 分类 A | 购买分类 B | 两个分类互不覆盖，后台分别处理。 |
| 分类 A，6 个月 | 再买分类 A，6 个月，价格相同 | Stripe 确认原支付页可继续时直接复用，保留原订单号。 |
| 分类 A，6 个月 | 改买 12 个月，或同套餐有新价格 | 确认旧单关闭后，按已确认的新报价创建订单。 |
| 一笔或多笔分类订单 | 购买 Everything | 核验所有重叠单，确认旧单关闭后再创建 Everything 订单。 |
| 升级 | 再次点击同一个升级方案 | 套餐、周期、价格及升级来源和抵扣快照均相同，且原支付页可继续时复用。 |
| 升级 | 确认购买其他分类 | 核验并关闭旧升级单，随后创建分类订单。原有订阅继续按其当前状态提供权限。 |
| 升级 | 第二个分类付款生效 | 对旧升级单发起 Stripe 核验。可关闭时关闭，处理中或支付状态尚未确认时保留并同步。再次升级时使用当前资格和价格。现有规则下，同时拥有两个有效付费分类没有 Everything 升级资格。 |
| 已含优惠券的升级 | Stripe Checkout 到期且未付款后再次升级 | 旧单进入过期历史。新报价复核源订阅和优惠券后，新订单自动应用仍有效且符合条件的抵扣。 |

- 学员付款历史仅展示已支付及已退款记录。未付款订单保留在后台。只有重新确认购买并核实旧会话未付款且已关闭后才可替换缺失链接的 Checkout。普通购买、试用和抵扣升级经确认后按 USD 创建 Checkout，关闭 Adaptive Pricing。仅复用身份、价格、币种锁定和支付状态均已核实的会话。无法确认归属、已收取外币或仍在处理的交易禁止自动替换。
- 确认购买后，服务端可以关闭归属已核实且未付款的冲突会话。同一报价需要替换旧单时，事务内分配新报价 ID 并保存 `replacesQuoteId`，原有效期和价格不变。重复提交使用同一替代报价。关闭网页不会取消订单。
- 原报价到期不延长或缩短 Checkout，服务端记录 Stripe `expires_at`。创建前保存幂等键和请求摘要，重试只核对同一购买意图。关单意图与结果分开保存，部分关闭后不自动新购。
- `payment-recovery-<环境>-<模式>.json` 在本地独立保存，托管环境使用 `app_files` 事务行。任务、租约、扫描范围和分页位置共同提交。网络查询不占用订单事务，写入前复查租约和退款。缺失的订阅及权益只按可信的原始付款和账期恢复。异常不自动退款。
- Stripe 验证订单归属、原 Checkout 或历史升级 Invoice、金额和价格后，才会复用或尝试关单。多个重叠订单先全部核验。任何一笔处理中、无法确定状态或关单未确认时，保留该订单，并阻止创建新单。若核验发现已经付款，先同步原订单，使这次替换停止，再由用户重新报价。
- Checkout 过期与明确取消分别保留在后台历史记录里。服务端在创建新订单时再次检查待支付冲突，避免多标签或多进程同时落下重叠订单。原订单 Checkout 仍用原订单号作 Stripe 幂等键。
- 升级抵扣仍由后端校验并自动应用。6 个月抵扣 US$39，12 个月抵扣 US$78，仅首张账单生效，续费按 Everything 原价。普通订阅仍按套餐价格结算。

Persistent Course learning mode (2026-11-19): the existing per-Course, per-context User preference and formal Study selectedMode represent the last explicit selection. The formal selectedMode recovers known choices where older automatic bookmark writes changed the User preference. Checkpoints continue recording actual mode and position without changing the chosen preference. Existing values and both mode bookmarks are retained. No migration is required.

Completed Lesson bookmark resume (2026-11-14): accepted completion remains irreversible and independent of the existing per-mode bookmarks. Reviewing a completed Lesson may update its latest position; subsequent entry restores the valid bookmark without clearing completion. No schema, migration or historical-data rewrite. Supersedes the earlier completed-Lesson entry-from-start rule.

Browser Back Course-state reconciliation (2026-11-14): CoursePage.bookmarkRevision is a nonpersisted aggregate of existing LessonBookmark.revision values. Accepted new saves advance it; replaying the same clientEventId does not. It is only a display invalidation hint, never a completion, ownership or Entitlement fact. No new stored field, migration or learner-history rewrite.

Study audit (2026-11-12): CourseSyllabusItem.completed is a nonpersisted projection of accepted server Lesson completion, exclusive with continuable. It does not restore Course percentage/completion columns. Locale navigation reports the current mode in a transient browser event; existing per-mode checkpoints and optimistic revisions remain the only persisted position facts. No DDL, new entity, migration or history reset. Retired Fluency placeholder translations/styles are UI-only removal.

Post-purchase mode entry (2026-11-12): entry intent is nonpersisted. The existing formal Course mode preference is saved only after the server resolves an accessible point for that mode; no usable destination means no preference write. Confirmation and automatic chooser display do not create Study events, bookmarks, completion, purchases or Entitlements. No database schema or migration change.

Course detail Lesson Continue label (2026-11-12): continuable is a nonpersisted CourseSyllabusItem projection of existing current-version bookmarks and accepted Lesson completion. No database field, event or historical record is added or rewritten.

Overview Course-card revision (2026-11-12): OverviewDisplayCourse adds nonpersisted learningState:not_started|in_progress|completed, lessonTitle and bookmark:{mode,lpNumber}|null. Completion requires a nonempty current Lesson list whose IDs all occur in the User's accepted complete events; a latest valid Course-wide bookmark supplies the continuation Lesson/mode/LP. Legacy percentages, completion dates, open events and reaching the final point cannot fabricate a Completed badge or a bookmark. Review checkpoints never remove completion. Existing list membership and storage schema remain unchanged.

Lesson entry revision (2026-11-12): completion and bookmarks remain independent and are never cleared on reentry. A genuine bookmark save also updates the existing User.courseLearningModePreferences[courseId].entitled field so unopened Lessons inherit the most recently used Course mode. No new persisted entity, migration or inferred historical position. Text reentry uses the bookmark's LP heading rather than its paragraph; the paragraph remains stored for live position capture. Language continuation is a navigation intent, never an access grant.

Independent Lesson bookmarks (2026-11-11, owner request): ProductStudyRecord adds optional lessonBookmarks keyed by Lesson id then video/text in the existing ORM JSON payload. Each value stores contentId, contentVersion, positionMs OR paragraphId, revision, clientEventId, updatedAt and server-derived lpNumber. Text anchors are ordinal reading blocks within a pinned content version, independent of viewport pixels. No new relational table or infrastructure. Migration 020_lesson_bookmarks initialises only missing maps; it preserves existing records and never fabricates exact positions from legacy cursors. Video and text positions are independent; only the most recently used mode is displayed as Video · Watched to N.M / Text · Read to N.M (native en-GB/zh-CN). Video LP uses the last authored start <= bookmark, falling back to the first LP. Preview never saves bookmarks.

Study data (2026-11-11, owner revision): Study complete events represent irreversible User/Course/Lesson completion across text/video modes. Playback reaching 98% saves completion silently; ended opens the next-action dialog. Manual completion remains available before that threshold. Text completion is manual only. Course percentages/highestProgress/completedAt are retired: existing history is retained, compatibility projections return zero/null and subsequent writes no longer calculate percentages. Resume cursors remain independent. My Learning cards omit progress bars and completion counts. Implementation: productStore, entitledStudyHistory, LessonCompletionBar, TextLessonCompletion, PreviewLessonView, LearningRoom, OverviewDesign and LearningOverview. Local service/API/browser regressions, type checks, scoped lint and production build passed. Target smoke and full Figma acceptance pending.

Separate preview/formal learning-mode preferences (2026-11-10): User adds optional `courseLearningModePreferences: Record<courseId,{preview?:"video"|"text",entitled?:"video"|"text"}>` in the existing aggregate/ORM JSON payload. Current server Entitlement selects the context for reads and transactional writes, including full-access Trial as entitled learning. Preview and formal choices never overwrite one another. Historical `courseLearningModes` is retained without promotion because it cannot prove the originating context. Verified entitled Study selected/current mode may restore an established formal learner's preference. Ambiguous legacy choices require one new selection in the relevant context; records and Study events are not deleted or rewritten. Identity-linking history guards include the new field. No SQL migration or billing/access change.

Study provenance revision (2026-11-03): ProductStudyEvent and ProductStudyRecord accept optional server-owned accessContext:"entitled"|"preview" in existing JSONB payloads; new preview access writes neither entity. Current Entitlement is still checked for each formal Study write. Legacy untagged events preceding the earliest known qualifying Subscription/paid Order service start are excluded from learning projections; mixed aggregates are rebuilt from qualifying events for display and normalised on the next genuine learning write. Explicitly tagged entitled history survives access expiry. Unknown historical boundaries retain compatible records only where access history exists; no inferred provider payment timestamp, bulk data deletion or reset of confirmed entitled progress is introduced. Preview-only old aggregates stay off My Learning and cannot seed paid course maxima/mode cursors/completion. Full-access Trial learning remains separate from free preview. Assessment accessibility is independent of Study/completion order and continues to require current Course Entitlement; it does not create a Study record. No relational DDL or historical assessment rewrite.

Pending Order review (2026-11-03): ProductOrder adds optional `paymentReview:{state,checkedAt,expiresAt,providerStatus,reason}` (unverified/awaiting_payment/processing/synchronising/unavailable) and `cancellation:{actorId,actorRole,createdAt}` in its existing JSONB payload. Review metadata is presentation/recovery evidence and cannot create access or overwrite a concurrent terminal Order. Natural provider expiry and explicit cancellation have separate display states; existing canceled rows remain readable. ProductOrderActivity supports check_payment/resume_payment/cancel_payment with learner/operator attribution and a deduplication key; legacy operatorId remains the actor identity field for compatibility. Existing transactional Stripe event/Checkout/Invoice uniqueness is reused. `ManagedOrder` is a nonpersisted minimal learner projection without provider identities, user details or stored payment URLs. New StripeUpgradeProration snapshots can pin `sourceVoidedUpgradeInvoiceId` only from an owned, recorded canceled upgrade; exact provider Invoice/customer/subscription verification allows fresh re-quotation after cancellation while unrelated unpaid/void invoices remain ineligible. No DDL, backfill, history purge, subscription-date rewrite or new Entitlement rule is introduced.

WeChat existing-email linking (2026-11-01): `emailBindingTokens` adds pinned `accountId`, `targetUserId` (null means no existing owner), and `completedUserId` for replay. Only active verified student targets and empty unbound single-WeChat sources are eligible. The original target User and business ownership remain unchanged; the WeChat Account retains its id/subject/AppID/OpenID/UnionID while its userId changes to the target. The source User is retained as disabled with `mergedIntoUserId`/`mergedAt`; its Sessions, verification/reset tokens and redundant welcome notification are removed. Same-source-browser Session rotation, identity transfer and token completion commit together in the existing product transaction. Used proof never mints a replay Session. A source history guard includes product records and independent assessment/group/helpdesk stores. `025_auth_identity_keys.sql` adds unique expression indexes on live `orm_rows` for normalized User.email, Account(provider,providerSubject), and binding tokenHash; runtime bootstrap/probe mirror it and local transactions validate the same identities. Legacy pending links without pinned identities must be reissued. This supersedes the older no-merge binding description below; no historical business consolidation or user purge is performed.

Mode-switch current cursor (2026-10-30, latest correction): `CourseModePosition` now projects the existing per-mode movable `knowledgePositions` cursor, not an outline maximum. Owned same-mode events supply latest-position recovery only when that cursor is absent/invalid/inaccessible. Course `progress`/`highestProgress` retain their maximum semantics independently. Whole-Lesson completion remains historical evidence and does not force a returning reviewer to the last point; a completion action naturally leaves its own mode cursor at the final point until a later review moves it. This supersedes the maximum/completed-end projection below. No new field, migration, history rewrite or access change.

Course-wide mode-switch position (2026-10-30): `CourseModePosition` is a nonpersisted `{lessonId,contentId}` projection. Existing per-mode knowledgePositions remain movable cursors; the maximum is recovered by active outline order from owned Study events and valid cursor/highestProgress evidence independently for text/video. Explicit whole-Lesson completion (or complete evidence for every active point in a mode, including legacy whole-Lesson events) promotes only the selected destination Lesson to its final accessible point, without manufacturing completion in the other mode. Missing/deleted/foreign/locked points are excluded. Existing records need no reset, stored maximum field, DDL or backfill; mode saves retain existing history/percentages/seconds and access rules.

Stripe-hosted receipts (2026-10-30): `HostedOrderReceipt:{kind:invoice|charge,url}` is a nonpersisted projection of a verified original Stripe payment, used only for an authenticated redirect. The provider URL is retrieved on demand, never stored or constructed from client input. `OrderReceipt` remains only for DEV demo HTML. This supersedes the local Stripe HTML projection from 2026-10-21. No DDL, history rewrite or Order/Payment/Subscription/Entitlement mutation.

Modeling life Lesson 02 Exhibits (2026-10-29): migration 019 adds one existing-style authored card/node to each text point 2.1/2.2, two image nodes with original triggerTime=37/160 to the first video point and two Lesson-scoped Exploration entries. The same original/thumbnail media references are reused within Course modeling-life; each rendering context has its own stable id. Existing Course JSONB fields and data types suffice. No DDL, asset upload, learner-history, assessment, purchase or access write; Lesson 02 readings from 018 are retained.

Modeling life Lesson 02 readings (2026-10-29): migration 018 fills the existing Course JSONB LessonResources.exploration.readings collection only when empty/missing, retaining exhibits. Three Lesson 01 entries are cloned with ids modeling-life-l2-reading-1..3 and lessonNumber=02; the requested consecutive ranges are pages 24–31 and lectures 14–18. No DDL, new entity, learner-history, assessment or access write. Existing nonempty operator lists remain unchanged.

Explicit Lesson mode selection (2026-10-28): existing ProductStudyRecord JSONB may contain optional selectedMode:text|video, written only by the authenticated explicit preference service for an already started Course. It distinguishes selected presentation from currentMode telemetry so a delayed old-mode event cannot undo the learner's choice in My Learning. Existing records without it retain their currentMode behavior. User.courseLearningModes remains the next-entry preference. No record/event is created by saving a mode; knowledgePositions, highestProgress, percentage, completion, seconds and Entitlements remain unchanged. Resume projections resolve the selected mode's saved point or current available fallback without rewriting that history. No DDL/backfill is needed.

Highest-progress Course action (2026-10-28): ProductStudyRecord gains optional server-owned `highestProgress:{progress,lessonId,contentId,mode}` in its existing JSONB payload. It is saved atomically only when the accepted course maximum increases. `currentLessonId`, `currentMode` and `knowledgePositions` remain movable resume cursors and cannot move the Course Start target backward. Existing records resolve the maximum from owned valid Study-event evidence, with a saved-percentage-over-Lessons fallback when provenance is unavailable; reads do not backfill or rewrite historical records. No DDL, bulk migration, completion/access grant or percentage reset is introduced.

WeChat UAT relay removal (2026-10-28): no User/Account/Session schema or identity rewrite. The unused `wechat_login_tickets` table is no longer created/probed by runtime bootstrap or read/written by the application. Shipped migration 011 and existing tables remain as historical artifacts; no DROP or live migration is part of this change. Each environment authenticates its own `appId:openid` identity using its own website application; changing AppID does not automatically merge existing scoped Accounts.

Modeling life first video offsets (2026-10-26): registered course-only migration 017 changes existing LessonContent.startSeconds from the shipped value 10 to 0 only for modeling-life-l1-video-1 and modeling-life-l2-video-1, preserving other offsets and author changes. Playback requests are transient client interaction state, not persisted progress or access facts. No schema or learner-history migration.

Authored text Exhibit cards (2026-10-26): existing LessonContent.html can carry top-level div data-exhibit-card markers referencing active LessonNode ids in that same content. Image nodes reuse existing url/thumbnail/description/source fields; text and video nodes have separate ids. Migration 016 adds two text cards from the current Lesson 01 video definitions, touching only courses and its update timestamp. No DDL, learner history or access facts change.

Modeling life Lesson 02 assessment content (2026-10-26): migration 015 uses the existing LessonResources.assessments shape for eight KnowledgeQuestion rows and one ApplicationQuestion, with stable Lesson-scoped ids and original workbook paragraphs. It only fills missing definitions in the Course JSONB payload. Existing authored data, learner lesson_assessments, Study and payment/access records remain untouched; no DDL or backfill of answers/completion. Course content stays in supplied English independently of UI locale.

Authored Lesson resources (Modeling life import): ProductCourse may contain source-authored outcomes/features. ProductLesson may contain preview:{textPointCount,videoLimitSeconds}, exploration:{readings,exhibits}, assessments:{knowledge:KnowledgeQuestion[],application:ApplicationQuestion|null}. These are existing Course JSONB content fields, distinct from per-user SavedAssessment records; absent resource configuration preserves previous Course behavior, while explicit empty definitions mean unavailable tests. LessonContent adds optional video startSeconds and exhibitMode authored/samples; LessonNode adds thumbnail/description/source. Static imported images use canonical /courses/<same-course-id>/<image-file> URLs in git, explicitly requested as public local assets. No new DDL, balance, price, access grant, user record or historical rewrite. Migration 008 inserts only the Science modeling-life Course and skips an existing matching identity.

Understanding test-count/sequencing revision (2026-10-23): Understanding completed/total count distinct Knowledge/Application Tests, with total=2 × current published Course Lesson count. Partial Knowledge ratings do not complete a Test; every card must be rated. Application completes after the existing server-timed review and saved submitted phase. SavedAssessment may retain latestResult:{completedAt,score:number|null} inside the existing JSONB record; it is derived only from completed server-validated attempts, preserving the last result and completion evidence during an explicit Retake without rewriting historical rows. Knowledge score is self-assessment; Application's existing sample Strong presentation adds no numeric AI grade or real evaluation service. First-Lesson assessment entry retains Study completion; following Lesson Tests require both preceding Tests completed. Retake does not revoke unlocked access or increment completion twice. No DDL, new table or catalogue/payment/Entitlement write.

Exploration sample aggregation revision (2026-10-23): no persisted entity/schema change. The local ExplorationLesson DTO carries server-authorised Lesson number/title/unlocked metadata; each distinct unlocked Lesson receives its own 4-reading/5-exhibit sample set and unique course/Lesson-scoped IDs. Course scope aggregates these sets, including earlier Lessons, without treating client progress as access or writing published course content. Existing sample resources remain shared intentionally; locked Lessons expose no sample rows.

Account name digit revision (2026-10-23): User.nickname remains the same persisted string, with the existing 1–50 Unicode-character limit and normalization, now allowing letters and numbers (for example test001) alongside existing name separators. This supersedes the earlier letters-only account-name restrictions, including the stale English-only/15-character table note below. Registration, profile editing and provider nickname validation share the rule; contact-person names retain their own existing validation. No DDL or historical-data rewrite.

AI subscription allowance policy (2026-10-28, supersedes annual doubling for PC Category/Everything): current ProductPlan offer projections use Category 6/12-month aiPoints=500/1100 and Everything=1500/3100. Other products/devices retain their previous policy. Stored plan values are not migrated or rewritten; new Quote.planSnapshot captures the offered allowance and existing snapshots remain immutable. No balance/history/credit-grant record, schema field or DDL; payment amounts and Entitlements are unchanged.

Receipt presentation revision (2026-10-21): `OrderReceipt` is a nonpersisted payment projection from the authenticated paid Order and its verified original Stripe Invoice/PaymentIntent/Charge. Provider paid_at/charge timestamp supplies the payment date; missing dates remain unavailable rather than using Order creation as payment time. It contains no card/account/remaining balance. AmountMinor and currency, Orders, Payments, Subscriptions and Entitlements remain unchanged; no DDL or historical rewrite.

Text Lesson preview (2026-10-20): TextLessonPreview is a nonpersisted delivery projection with rule (third-point or half-text), per-point full/partial/locked state and legacy-body indicator. It follows live Course Entitlement; it cannot grant access or modify Subscriptions. Active text/PDF metadata determines outline order, with only the first two text points open when there are multiple points. Single/legacy rich text uses a Unicode/entity-safe first-half prefix, complete retained HTML markup and only visible exhibit references; images count as one renderable unit. Locked points retain public metadata only. Partial PDF delivery is unavailable and full PDF URLs are withheld. Hidden content is replaced with blurred visual placeholders rather than serialised secret text. Existing StudyRecord maximum/cursor/history persist unchanged; preview writes to locked point identities are rejected. No migration or new persisted field.

Confirmation display DTO: `SubscriptionConfirmationDisplay` is derived, not persisted. It contains plan kind/category count, an explicitly estimated new-purchase schedule from the Quote timestamp (UTC month-end clamped), and Upgrade source labels/points plus valid-until, renewal instant and remaining days from the pinned Stripe proration snapshot. It creates no payment, Subscription date or Entitlement and changes no stored record. Trial has no estimated paid schedule. Upgrade's sourceRecordedValidTo remains concurrency evidence, not a replacement for verified provider periodEnd.

JSONB Quote comparison correction (2026-10-18): Quotes and Orders persist through orm_rows.payload JSONB, whose object key order is not a business fact. StripeUpgradeProration comparison now checks all fields and values strictly with isDeepStrictEqual rather than serialized text order. The persisted snapshot, pinned prorationDate, actual Stripe period/anchor, expiry and sourceRecordedValidTo concurrency evidence retain their existing shape and meaning. No historical record repair or DDL is needed.

Checkout origin correction (2026-10-17): Order.checkoutOrigin remains a server-validated, pinned browser origin. DEV's exact configured www/apex Portal pair may retain either HTTPS origin so host-only login cookies and return navigation stay on the user's host. This does not merge users, relax Entitlement/payment ownership, rewrite existing Orders or introduce a schema/configuration migration. Container loopback request URLs no longer override an already verified public Origin.

Access-bounded Course action (2026-10-17): StudyRecord.currentLessonId, knowledgePositions, progress and completedAt are historical/resume facts and cannot select a locked Lesson as the current public entry. Without live Course Entitlement, CoursePage.actionLessonId uses the existing public first-Lesson action, independently of preserved historical progress. Entitled learners keep their saved/final-Lesson resume. Category Science and Course Epicureanism retain distinct coverage; a common displayed Course category does not imply common access. No schema or record repair is introduced; retained private-Lesson history is valid after past access and is not itself dirty data.

Verified legacy period compatibility (2026-10-17): StripeUpgradeProration optionally retains sourceRecordedValidTo, the unchanged local expiry used to reject concurrent source-record changes. Only after verifying the original paid legacy Checkout may the preview use actual Stripe periodStart/End and billingCycleAnchor instead of callback-time-derived local dates. Re-preview and fulfillment retain those exact provider bounds. Existing modern snapshots keep strict period equality. No historical date rewrite or DDL is needed; browser input cannot enable this server-owned path. Legacy metadata may omit app but must still contain matching Order/User/Plan identifiers, with all provider/payment checks retained.

Legacy Stripe upgrade source (2026-10-17): historical paid Orders may lack a Price snapshot. `LegacyStripeUpgradeSource` carries server-owned original Checkout/Order/User/Plan/customer/subscription identities and the recorded amount/currency for a read-only provider verification. The verified original line-item Price is pinned in the new upgrade Quote; the original Order and Subscription remain unchanged by quoting. No DDL or bulk backfill. Invalid/missing evidence never grants access or produces a fabricated quote.

Course maximum-progress revision (2026-10-17): StudyRecord.progress is the greatest accepted outline percentage over its lifetime; equal/lower candidates never replace it. knowledgePositions/currentMode/currentLessonId remain resume facts and can move backwards independently. Opening text/PDF points or starting a selected video point uses its same-mode ordinal over all active Course outline points; rounding stays below 100 until the final point. ProductStudyEvent gains optional completeLesson for explicit Next Lesson completion. With complete event and a validated learningMode, the service derives that Lesson's last point and expands its read-side completedContentIds to all same-mode points in that Lesson. Completed Study lesson evidence remains separate from reaching a course percentage. Existing record/event JSON storage and unique client event semantics remain, so no DDL or bulk rewrite is required. This supersedes earlier documentation permitting stored progress to decrease or Overview to calculate another completion-only percentage.

Application simulated review revision (2026-10-17): SavedAssessment's existing JSON record gains optional evaluationStartedAt, derived only by the service. Application attempt.phase is answer/evaluating/submitted. Nonblank evaluating answers start or reuse one review; changing an in-flight answer conflicts. Submitted requires the same answer and at least 3000ms since the persisted start, or an already completed identical answer; direct/early completion is rejected. Draft/evaluating keeps completedAt null; completed result stores completedAt and reports one answered question/100%. Existing submitted records remain readable as completed results. Knowledge retains six sample cards, independent per User/Course/Lesson/kind. Evaluation feedback is the explicitly requested simulation, not an external-provider assessment or numeric score. Storage remains the existing lesson_assessments JSONB/local repository, with the same event/version constraints; no DDL or bulk history rewrite.

Subscription/navigation follow-up (2026-10-17): no DDL or historical payment mutation. Receipt display may use an existing Order.stripeCheckoutSessionId when Invoice/PaymentIntent identities were not recorded; it resolves only that original paid Session, never a subscription's latest Invoice. Session/order identity, paid status, amount, currency and recorded subscription must agree before exposing its receipt. Portal navigation uses the read-only contracts/portal-session.ts identity projection; this does not grant Course access or alter subscription facts.

User-confirmed revision: paid subscriptions with auto-renewal off may turn it on again before the original expiry. This supersedes the previous Phase 1 no-restore rule for paid subscriptions. Cancel/resume use separate persisted operation identities and Stripe cancel_at_period_end true/false, retain the same period/anchor and do not create a new purchase or revive expired/refunded access. Trial resume still uses its original trial window.

My Subscription presentation groups product history across terms and repurchases and follows explicit paid upgrade sourceSubscriptionId links into Everything without duplicating the upgraded Category in Past. Subscription displayState derives expiry using validTo/graceEndsAt without changing stored access. An optional renewalChange {id,subscriptionId,action,reasonCode?,reasonText?,completed} is persisted in the existing Subscription payload to recover provider response/storage failures with the same Stripe idempotency key. Local cancellation state/feedback and completion marker are committed atomically. No DDL or history rewrite.

Stripe-prorated upgrade adds optional typed `upgradeProration` snapshots to the existing ProductQuote/ProductOrder payloads (`contracts/stripe-upgrade.ts`). The snapshot pins Stripe subscription/customer/item/source Price, original service period/billing anchor, proration timestamp, debit, unused-time credit, adjustments, invoice total and amount due. Quote/Order amountMinor is invoice.amount_due; price remains the same-term Everything renewal Price. Native upgrade orders retain sourceSubscriptionId and the original stripeSubscriptionId, gain a unique recorded stripeInvoiceId and use the existing serialized aggregate mutation to reserve at most one pending native upgrade for that source and reject conflicting Category purchases. Stripe update idempotency is derived from the persisted Order id; Stripe event identities and invoice association are deduplicated within the existing atomic persistence path. Payment success expires local Category entitlement and creates Everything entitlement using the original period start/end and same Stripe subscription/customer. Pending/failed upgrade invoices do not extend Category access or grant Everything; voided invoices cancel the pending order. Existing upgradePrice snapshots are historical one-time Checkout compatibility only. No DDL or historical data rewrite; no fake display estimate or local amount-difference calculation is used by new Stripe upgrades.

Subscription selection adds a read-only DTO, not a persisted ownership flag. Current paid Subscription states active/cancel_at_period_end/grace count only until their effective access expiry (graceEndsAt when applicable); trials, expired rows and other users do not count. Distinct Category scope identities determine the five selection states; live Everything takes precedence. Two or more Categories prevent Everything upgrade/direct purchase. The design sample amount is replaced with the Stripe-calculated Quote amount; it is never hard-coded. No DDL or historical data rewrite.

Overview completion display correction: no entity/schema changes. Study record progress/knowledgePositions remain navigation-position facts. Overview's progress/Completed label is a read-side calculation over explicit complete events matching active content identities; legacy whole-Lesson completion counts only for body-only points. An open or playback event cannot complete a point, and stale positional completedAt is ignored by this display calculation. No bulk history reset or data migration is performed.

This file is the **standard data model**. Entities are tables with fields and constraints, not a JSON document and not a GitHub `/blob/` page. Cite it as `docs/phase1/domain-model.md`.

Live DEV/SIT persist those entities as PostgreSQL `orm_rows` (one JSONB payload per row) plus `app_files` / S3 for files. `learning_guide/product.json` is a snapshot, not the model. Dedicated column tables remain the `001`–`008` migrations below.

## 1. 实体关系

```mermaid
erDiagram
  USER ||--o{ ACCOUNT : has
  USER ||--o{ SESSION : opens
  USER ||--o{ ORDER : places
  USER ||--o{ SUBSCRIPTION : owns
  USER ||--o{ ENTITLEMENT : receives
  USER ||--o{ STUDY_RECORD : starts
  USER ||--o{ NOTIFICATION : receives
  COURSE ||--o{ SECTION : contains
  SECTION ||--o{ LESSON : contains
  COURSE ||--o{ COURSE_PRICE : sells
  PLAN ||--o{ COURSE_PRICE : defines
  PLAN ||--o{ ORDER : selected_for
  ORDER ||--o{ PAYMENT_ATTEMPT : has
  ORDER ||--o{ REFUND : has
  PAYMENT_ATTEMPT ||--o{ STRIPE_EVENT : reconciled_by
  SUBSCRIPTION ||--o{ ENTITLEMENT : grants
  COURSE ||--o{ ENTITLEMENT : covers
  COURSE ||--o{ STUDY_RECORD : studied_as
  LESSON ||--o{ STUDY_EVENT : records
  STUDY_RECORD ||--o{ STUDY_EVENT : contains
```

## 2. 表和关键字段

Helpdesk tickets (migration `017_helpdesk_tickets.sql`, Portal is the single writer): `helpdesk_tickets` (UUIDv7 id, unique `number` LG-YYMMDD-NNNN from `helpdesk_ticket_counters` per UTC day, snapshot `user_id`/`user_email`/`user_name`, `contact_email` (reply address), locale, category (technical_support/course_content/payments_subscriptions/other), subject 1–120, status, assignee id/name, `sequence` = last event sequence for optimistic concurrency, `confirm_due_at`, `closed_at`, `close_reason`, rating 1–5, `last_message_at/by`, unique `client_event_id` + `payload_hash`, `suggestion_id` (declined Admin suggestion), `unread_by_agent` (raised only by a learner message, cleared only by mark_read)); `helpdesk_ticket_messages` (author kind/id/name, body 1–5000, `internal`, ≤5 `attachment_ids`, unique `client_event_id`); `helpdesk_attachments` (PNG/JPEG/WebP/GIF/PDF/TXT/CSV/DOCX/XLSX ≤10 MB, `storage_key` in the existing fileStore/S3 store); `helpdesk_ticket_events` (CloudEvents 1.0 field names, `data` {from_state,to_state,actor,reason?,message_id?,rating?,suggestion_id?,tag?}, UNIQUE (subject, sequence), unique `client_event_id` of the command); `helpdesk_ticket_tags` (PK ticket_id+tag, tag 1–32, ≤10 per ticket by the service). Common Questions and suggestions are Admin data (one writer per dataset); Portal only reads them through the Admin integration API. Ticket update + message + attachments + event commit in one transaction guarded by `sequence = expected`. State rules live only in `modules/helpdesk/domain.ts` (`TRANSITIONS`). No FK to users (live Users are in `orm_rows`). DEV without PostgreSQL uses `data/knowledge_system/helpdesk/store.json` only when STORAGE_BACKEND is local and the environment is not production. Rollback retains the tables (support history). Helpdesk v2 (migration `018_helpdesk_v2.sql`): `helpdesk_tickets.flagged_at/flagged_by` (agent flag, events `ticket.flagged`/`ticket.unflagged`) and `helpdesk_assist_log` (each AI answer shown to the learner: Admin's suggestion id or a Portal UUIDv7, learner, source submit/chat/chip, question, FAQ id/question, verbatim answer, first-wins feedback, linked `ticket_id` when the learner's own unlinked row under 24 h old is named in `assistIds`/`suggestionId`). FAQs are Admin data; Portal reads them through the integration API.

`contact_requests` (migration `014_contact_requests.sql`) stores `id` UUID primary key, unique `client_event_id`, server-computed `payload_hash`, optional server-derived `user_id`, first/last name, email, optional phone, subject, message, consent, locale, status (`new`/`closed`) and created timestamp. It is independent of the product aggregate and survives product snapshot updates. `(status, created_at DESC)` supports support-queue queries. The unique client key and payload comparison make uncertain retries safe; no user FK targets the legacy users table because live Users use `orm_rows`. Explicit local development uses one atomic file per client event under `contact_requests`; production fails closed without configured PostgreSQL persistence. Apply with `npm run contact:migrate -- --apply` using the intended environment's configuration; default is a dry run. Schema bootstrap includes the same additive DDL. Rollback retains contact history; do not drop records to roll back application code.

| 表 | 必要字段 | 约束 |
|---|---|---|
| `users` | `id`, `email`, `status`, `locale`, `nickname`, `created_at` | email 唯一；nickname 仅英文、最多 15 个字符、禁止特殊字符 |
| `accounts` | `user_id`, `provider`, `provider_subject` | `(provider, provider_subject)` 唯一；provider 账号不按 email 自动合并 |
| `sessions` | `id`, `user_id`, `expires_at`, `revoked_at` | reset password 后撤销旧 session |
| `courses` | `id`, `slug`, `category_id`, `status`, `public_first_lesson_id` | `slug` 唯一；只发布完整内容 |
| `sections` / `lessons` | parent id、`sort_order`、title、content、duration、status | 同一 parent 下 `sort_order` 唯一；发布时锁定版本 |
| `plans` / `course_prices` | scope、scope id、device、term months、currency、amount、stripe price id | plan 配置由 Course Manager/Operator 管理；金额以最小货币单位保存 |
| `orders` | `user_id`, `plan_id`, `amount`, `currency`, `status`, `source` | 金额由服务端 quote 生成；不能由客户端传入最终金额 |
| `payment_attempts` | `order_id`, `stripe_checkout_session_id`, `stripe_payment_intent_id`, `status` | 外部 id 可唯一；记录每次尝试，不覆盖历史 |
| `stripe_events` | `event_id`, `event_type`, `payload`, `processed_at`, `result` | `event_id` 唯一；重复 webhook 返回 200 且不重复写入 |
| `subscriptions` | `user_id`, `plan_id`, `state`, `valid_from`, `valid_to`, `cancel_at_period_end`, `stripe_subscription_id` | 状态转换只由 Subscription Management / Payment Management 写入 |
| `entitlements` | `user_id`, `scope`, `scope_id`, `device`, `state`, `valid_to`, `source` | 访问判断只使用当前有效记录；历史不删除 |
| `study_records` / `study_events` | user/course/lesson、event type、seconds、client event id | client event id 唯一；时间累计由服务端限制上限并去重 |
| `notifications` | `user_id`, `type`, `title`, `body`, `read_at` | 逐条读写；header unread count 使用查询结果 |
| `study_groups` | `id`, `title`, `course_id`, `about`, `host_user_id`, `status` | one Course; Course is immutable; status `active` or `cancelled` |
| `study_group_memberships` | `group_id`, `user_id`, `role`, `joined_at`, `left_at` | role `host` or `member`; one active membership per user and Group |
| `live_sessions` | `id`, `group_id`, `starts_at`, `duration_seconds`, `max_participants`, `ai_tutor_enabled`, `status` | duration is scheduled as 600, 1200, 1800, or 2400 seconds (owner 2026-10-29); stored rows may also hold the earlier 2700, 3600, or 5400; max participants 2–6 including Host; status `scheduled`, `live`, `completed`, or `removed` |
| `study_group_meetings` | `id`, `session_id`, `started_at`, `ended_at` | one row when the Host starts the Session; not a token audit |
| `study_group_tutor_requests` | `id`, `session_id`, `user_id`, `client_event_id`, `text`, `received_at`, `in_flight` | one in flight per session; same client event id returns the original text; no system prompt and no model answer |
| `audit_events` | actor、action、entity、payload、created_at | Refund、Resynchronise Payment、发布和权限变化必须有记录 |

## 3. 状态规则

Application 评分继续使用 `lesson_assessments.record`。仅同一个 evaluationId、同一份提交及其绑定可恢复。可恢复失败保留私有 `assessmentJob`，去除到期调度和租约，记录冷却时间。人工恢复写入一次性事件、原版本和已用次数，使用现有末轮补全协议。成功后保留必要回执，清除补全证据。公开投影去掉任务、私有证据及教学上下文。旧失败记录缺少可信检查点时不恢复。更换答案使前一版本写入失效，已完成的历史结果保留。无需迁移或回填。

自动准备最多 3 次，自动评分最多 4 次，总预算 6 分钟。人工恢复最多再准备一次和评分一次，有独立截止时间。预占后中断也计入次数。提交配额只统计新评估。教学反馈可能影响最终档位，四个维度显示齐全时仍可能处于 pending。只有完整成功才发布正式结果、启用对应 Tutor。

Historical fixed upgrade compatibility (superseded for new payments by Stripe proration above): retain existing upgradePrice snapshots and callbacks for already-issued one-time Checkout sessions. Do not create new fixed $60/$120 upgrade payments or require their Price configuration for native upgrades.

Knowledge-point progress revision: `ProductStudyRecord` adds optional `currentMode` and `knowledgePositions` (video/text → `{ lessonId, contentId }`); `ProductStudyEvent` adds optional `learningMode` and `contentId`. Identities, not client percentages or ordinal numbers, are persisted in existing JSONB/aggregate payloads. No relational DDL/backfill; historical lesson-only records remain readable until point-aware navigation. Server derives ordinal/denominator from active course content each time, excluding other modes and inactive content. Per-mode current positions can move backwards and cannot grant access. Course percentage reaching 100 is a position indicator, independent of an explicit complete-Lesson event or a video's >=98% completion prompt.

Lesson knowledge-point access: the numbered entries (1.1, 1.2, etc.) are the owning Lesson's `LessonContent` items. Every active item inherits that Lesson's server-authorised access; no separate knowledge-point Entitlement or prerequisite completion is required. Disabled/unpublished content remains unavailable, and preview limits still apply to preview-only access.

Personal Settings Device management (BUG-0428): the existing Session JSON payload in the ORM stores optional `device` metadata. The sign-in request is mapped to a small set of system/browser labels. The optional `browserDevice` holds allowlisted display labels that fill compatible missing values in the original request metadata. Password authentication can include those labels, and the first authenticated Portal header refresh can complete its own session after any sign-in, including OAuth and older sessions. A session-specific proof prevents a delayed request from updating a different session. The Settings request can display additional labels from its own browser while the write is pending. Other sessions without labels display Unknown. Session creation stores only a trusted CloudFront country/region code. A valid stored code takes precedence. For the current session alone, Settings can display the current request’s verified country when the login country is missing. This temporary value expires with the response. No historical record changes. Other sessions with no saved country and requests with neither source display Unknown. Persisted metadata consists of the classified device type, system, browser and nullable country/region code. Expiry and explicit logout remove a session from the device list. Password sign-in preserves active sessions classified as the other device type, so an identified PC and mobile can stay signed in together. Session replacement for matching or unknown device types follows the existing password flow. Browser-reported presentation labels do not affect session replacement. The email-binding merge preserves the same browser’s device metadata when it rotates its session. No SQL migration is needed for the optional JSON field.

Device list (BUG-0447). Render one row for each active login, including multiple devices of the same type. Show a PC or Mobile row with localized None spanning the Device and Location columns when that category has no active login. Keep real devices with unknown labels or location visible, using the localized unknown value for missing details.

During PostgreSQL hydration, a session row that omits only `device.countryCode` can retain the stored country from the product snapshot. The login must be active, its ID unambiguous and its entire record identical after filling that single field. An explicit null, an absent device, or any conflicting metadata leaves the SQL record unchanged. Reads make no writes. The next successful product transaction persists the reconciled login metadata in both copies. Request-only settings locations never enter this reconciliation.

Mandatory WeChat email binding supersedes the previous rule allowing no-email sessions for business access. A valid active WeChat session without verified email is accepted only by binding-specific identity readers; normal Session readers require a nonempty verified email. The additive JSON collection `emailBindingTokens` contains ProductToken fields plus pending `email`. Tokens are hashed, expire in 24 hours, and are issued atomically with a 60-second per-user cooldown. Reissue removes superseded tokens. New links awaiting mail transport acknowledgment carry deliveryPending. Existing links without that flag keep their legacy display behavior until expiration. Confirmation rechecks current ownership and active status atomically. An unused address stays on the same User. For a verified existing address, the approved existing-email flow transfers the eligible WeChat Account to the pinned student. Orders and subscriptions are never transferred, no password is created and replay issues no session. Existing JSON stores initialise this collection on read. No relational migration is applied; the separate production relational migration remains outstanding.

Stripe lookup-key payment additions: `ProductQuote.price` / `ProductOrder.price` contain `stripePriceId`, `lookupKey`, `amountMinor`, `currency` and the display tier `termMonths`. New recurring Price snapshots also store `billingPeriod` with `interval` (`day`, `week`, `month` or `year`) and positive integer `intervalCount`. Older snapshots can omit it and retain their original month checks. `planSnapshot` preserves scope, display tier and AI Points. Verified Invoice lines or the initial Subscription Item supply actual service timestamps. Renewals keep the subscribed Price across catalogue changes. A failed renewal stores the invoice period separately from three-day grace. The optional internal `ProductSubscription.stripeGraceInvoiceId` identifies the debt that opened grace and is cleared on recovery. A matching paid invoice can restore a shorter still-current period, subject to refund, replacement and status checks. No new migration is required. An order also fixes Checkout origin and locale for identical idempotent retries. `009_product_payment_keys.sql` adds unique event, quote, Checkout and invoice identities. The existing product aggregate remains JSON: PostgreSQL deployments serialize writers using a transaction advisory lock and commit the JSON and payment identity constraints together; local DEV uses the process queue and atomic file rename. This is not a migration of all product entities to relational tables, and local storage must remain single-process.

WeChat Account additions: `wechatAppId`, `wechatOpenId`, optional `wechatUnionId`; `providerSubject` is `${appId}:${openid}`. `User.email` is nullable; absent email means `emailVerifiedAt = null`. An active linked WeChat account is sufficient for application Session validation, while password login continues to require verified email.

The current JSON store migrates a legacy unscoped OpenID/UnionID on the next successful provider authentication, using only IDs returned by WeChat. It retains userId and associated records, clears legacy `wechat-*@local.invalid` email and verification, and rejects multiple matching Accounts. Existing real contact email is preserved. With missing UnionID, a legacy UnionID-only identity cannot be recovered until WeChat returns that ID. Before changing AppID or enabling multi-instance traffic, reconcile legacy Accounts and migrate to relational repositories with unique `(provider, provider_subject)` constraints. Runtime rows today live in `orm_rows` and a `product.json` snapshot; the `001`–`008` column tables are still outstanding.

```text
Trial Active -> Trial Canceled -> Trial Active（原 trial_end_at 之前可恢复）
Trial Active -> Trial Expired
Active Subscription -> Cancel at Period End -> Expired
Cancel at Period End -> Active Subscription (before original expiry; user-confirmed revision)
Active Subscription -> Payment Grace -> Active Subscription 或 Expired
Order: created -> checkout_open -> paid / failed / canceled
PaymentAttempt: created -> pending -> succeeded / failed / refunded
```

状态变更必须在一个数据库事务中完成所需的 `Order`、`PaymentAttempt`、`Subscription`、`Entitlement` 写入。外部 webhook 乱序时，以 Stripe 当前对象状态重新读取并安全重算。

## 4. PostgreSQL 迁移顺序

```text
001_users_accounts_sessions.sql
002_courses_sections_lessons.sql
003_plans_prices.sql
004_orders_payment_attempts_stripe_events.sql
005_subscriptions_entitlements.sql
006_study_records_events.sql
007_notifications_audit_events.sql
008_app_files_and_ks_links.sql
```

本地可用 Docker PostgreSQL；DEV/SIT/UAT/PPE/PROD 使用各自 RDS database 或 schema，不共享生产数据。

Lesson public metadata includes optional `summary` (plain text, maximum 500 characters). Existing aggregates without it remain valid. It is independent of body/contents and section title; no relational DDL is needed for current course aggregate persistence.

User stores optional `courseLearningModes: Record<courseId, "video" | "text">`. Missing entries mean no confirmed choice. This additive metadata persists in the existing User payload via the product transaction/repository and PostgreSQL ORM snapshot; older users require no DDL or backfill. The account and course form the unique key. It selects a media presentation only and cannot change Entitlement, Order, Payment or Subscription.


Overview presentation sample: `contracts/learning-overview-display.ts` separates `LearningOverviewCourse` (mode, progress, currentLesson, currentLessonId) from `PreviewOverviewCourse` (course identity only; no progress). Per user request all published catalogue courses appear in both lists temporarily. `services/learningOverviewDisplay.ts` creates deterministic sample percentages without creating or modifying Study Records, Study Events, Entitlements or user learning-mode choices. No schema migration.


Subscription record presentation: `contracts/subscription-records.ts` defines the minimal Subscription/Order DTOs and `services/subscriptionRecords.ts` groups renewal payments by Stripe Subscription id, or local source/plan/service period. Paid/refunded historical products without a Subscription row retain payment history with an unavailable status; the UI never infers active/expired access from an Order. No schema or data migration. Product presentation still comes from the server-pinned Price/plan snapshot.
# Sample Knowledge Test UI state

KnowledgeQuestion and KnowledgeResponse are session-local presentation data for the six sample cards requested for the completion dialog. Ratings are self-assessments, not authoritative automated grades. Result grouping and percentage are derived from those ratings. They are not persisted as LessonCompletion, Entitlement, subscription or production assessment facts.


## Application Test sample state

ApplicationTestSample contains the single design prompt and illustrative feedback. The dialog keeps the answer and simulated evaluation state in memory until it closes. Fixed sample feedback is not a production AI grade and does not create Understanding/Assessment records, LessonCompletion or Entitlement. No database changes.


## Understanding overview presentation sample

UnderstandingOverviewDisplay has completed/total/percent plus ordered sample lesson titles and presentation states completed/current/locked. These are the explicitly requested Figma sample values; they are independent of the course's authoritative Study records. The actual course identity, published state, requested lesson ownership and access are resolved on the server before the sample page is rendered. No schema migration or persisted assessment state.


## Exploration presentation samples

Reading metadata and course exhibit cards are user-requested samples generated for the currently displayed course. Card IDs include course ID, while media reuses local sample assets. Future locked-card placeholders are presentation elements and do not calculate or change Entitlement or lesson availability. No persistence is introduced.


## Real Understanding participation records (supersedes session-only assessment samples)

Application evaluation recovery keeps the original submission, verified rows and private proof in the assessment record. A manual reservation retains the previous attempt counters until dispatch. A worker may release an undispatched reservation if the service becomes unavailable again. It cannot refund an expired lease where dispatch is uncertain.

The latest provider observation uses the existing app_files storage or its local file equivalent. The key covers environment, course, course version and release. Each observation contains only a scope digest, time and availability. A success uses request start time and a refusal uses receipt time. A matching later success may reopen an eligible older failure. Historical provider_403 records require a valid checkpoint and a newer successful observation. There is no migration or bulk replay.

lesson_assessments (015_lesson_assessments.sql) stores one current attempt per (user_id, course_id, lesson_id, kind), where kind is knowledge/application. version is a positive optimistic revision; last_event_id is a unique UUID retry key and payload_hash detects changed retry payloads. record JSONB stores bounded actual answers, self-ratings, current question/phase, server completion/updated timestamps. It does not store or accept an AI score. User identity is always derived from Session. Study, Order, Payment, Subscription and Entitlement records are independent. Snapshot/ORM product writes cannot overwrite assessment rows. Explicit local development uses an atomically replaced per-user/course file with an exclusive cross-process lock; managed environments fail closed without persistence. No historical UI sample progress/score is backfilled.

Knowledge progress is explicitly rated cards / the existing six sample cards; its score is self-assessment only. Application progress is 0/1 until a nonblank answer is submitted and then 1/1; submitted is not AI evaluated. A lesson's participation is complete only with both Knowledge complete and Application submitted. Course progress counts those lessons against actual current lessons. Study explicit completion unlocks that lesson's test entry, not the displayed Study cursor/100% alone. Saved records remain owned by the same user, and current Entitlement remains required for reads/writes.

## Coupon upgrade (2026-11-15)

New Quote/Order.upgradeCredit stores an immutable new_subscription_credit snapshot (source Order/Stripe Subscription/Customer/Price, target Product, Coupon, list/credit/base amounts). Paid Order records listAmountMinor, taxAmountMinor, actual amountMinor and a durable upgradeCancellation task. Source Subscription.supersededBy links the replacement local Subscription; existing states remain valid and old paid Orders are never rewritten. These additive JSON payload fields use the existing aggregate/ORM transaction; no SQL migration. See [stripe-coupon-upgrade.md](stripe-coupon-upgrade.md).


## Subscription grant identity and provider refunds (2026-11-16)

ProductEntitlement adds optional subscriptionId in the existing aggregate/ORM JSON payload; all newly created grants set it. Historical grants bind only to one same-user/source/scope/device Subscription, preferring an exact validTo match. Ambiguous associations are left untouched; reads do not persist projections, and the next aggregate transaction persists proven associations. Cancellation, grace, renewal and refund updates use the bound Subscription identity. ProductOrder adds refundedAmountMinor (monotonic cumulative successful provider refunds) and stripeRefundChargeId; partial/pending/failed refunds do not revoke access. Event deduplication and all resulting changes commit together through the existing product transaction. No relational DDL or deletion of historical learner/payment data.
Application assessment (2026-11-16): existing lesson_assessments.record JSONB adds server-owned evaluation metadata/result. Result stores feedback, submitted original answer, reference snapshot (available/unavailable), Release identity and evaluationId. Latest completed result may retain an ApplicationResponseBand alongside null numeric score during Retake. Legacy submitted entries remain historical submissions and do not acquire AI feedback/Strong labels. Draft writes cannot forge evaluation or overwrite an active claim. No SQL migration or knowledge changes.


Three-band Application display (2026-11-16): new feedback persists strong/developing/needs_review under application_feedback.v2. Existing five-band feedback and retained latestResult.band values are interpreted through a nonmutating display mapping; no data migration, backfill, reassessment or SQL change. The evidence-review flag remains independent of the learning band.


Application submission snapshots (2026-11-16): submissions are server-owned JSON record entries, never accepted from client writes. Each stores the accepted answer, submission time, id and optional evaluated result. Revision drafts retain the prior submissions and latest completed grade. Existing evaluated rows are copied into snapshots on the first subsequent draft write. A retry does not create a second submission snapshot. No DDL or bulk historical rewrite.

## Admin video segments

A lesson can have an ordered list of video segments per learning language. Segment IDs remain stable through reordering. Point and exhibit times are segment-local. Trial cutoffs measure the elapsed position from the start of the lesson.

## Live session reschedule delivery (2026-12-16)

The session owns an optional `pendingReschedule` value (PostgreSQL `live_sessions.pending_reschedule`, migration 033). An unchanged timestamp leaves it untouched. A move invalidates the prior reminder markers and replaces the pending generation atomically with its new start, move time, planned recipients, immediately due reminders and availability time. Old rows without this value have no queued work.

After commit, coalesced wake-ups start the move worker and, when needed, the separate reminder mail dispatcher. A periodic scan and startup recovery cover restarts. The notification store tracks the current move per session so a delayed writer cannot supersede a later withdrawal. Only confirmed pre-delivery connection failures qualify for another mail attempt.

The worker claims a generation with an expiring lease, releases the database transaction before external work and checks ownership again before settling. The catalogue event key identifies a move per recipient or a reminder per recipient and start. Successful work leaves the queue. The next move supersedes outstanding work. An expired, cancelled or superseded session cannot authorize a new delivery. SMTP delivery runs through the existing notification scheduler and rechecks the current booking.

## 课程署名和通知渠道（2026-12-18）

课程每种语言单独保存可选的 `professorName`。教授姓名、学习资料授权方、课程提供的功能分别维护。未填姓名时不显示署名，不采用其他语言或旧的全局教授字段。姓名不占功能条数，也不改变顺序。缺少姓名的旧快照可继续读取。

订阅类的 `enabled` 和 `locked` 保持原义。`SUB_RENEWAL_SUCCESS` 与 `SUB_UPGRADE_SUCCESS` 各有一个独立的 `emailEnabled`，初始为 `false`。英文和中文使用同一事件开关，文案分开保存。只对事件入库时允许的成功邮件保存变量和当时的中英文邮件文案。领取和实际发送时再次核对开关，按学员的当前语言取出原文案。缺少该快照的历史成功消息不补发。开关发生变化时取消该模板尚未发出的待办，重新开启不追补历史。邮件服务已接收的邮件无法撤回。站内信不受邮件开关影响，Stripe 收据按原规则运行。

成功通知依赖本次账期已经生效且尚未结束。仅补记历史发票、已由新订阅替代、退款或已停止服务的事件，不能单凭发票状态生成续费成功通知。通知判断复用已有权益处理结果，不改订单和权益的写入条件。

## 普通新购的 Stripe 订阅预览

普通 Stripe 新购的 `ProductQuote.stripeSubscriptionPreview` 仅供确认页预览。它与同一报价的 Price、USD 金额绑定，开始时间取订阅明细 `period.start`，结束及预计续费日期共用 `period.end`，按 UTC 展示。正式订阅和权益仅使用验证后的实际账单周期。旧报价、试用、升级和 Demo 允许缺少该字段。
