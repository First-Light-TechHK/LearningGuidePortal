# 订单支付确认与模拟数据规则

## 正额支付确认

订单金额使用买家实际支付的最小货币单位和原交易币种。签名 Stripe 事件负责唤起核对。Portal 从已绑定的 Checkout、发票或订阅查回 Stripe 当前对象，核对订单、套餐、客户、订阅、价格及交易身份。发票全额付款必须对应一笔已分配、已成功捕获的真实 Charge。同一 PaymentIntent 或 Charge 只能确认一笔订单。生产接受 live。SIT、UAT 和 Sandbox 要求 test 密钥与 Sandbox 标记。本地 Stripe 路径依据明确密钥模式核对每一层对象。就绪检查、签名回调和结算读取共用该环境判定。未知环境拒绝确认。

`InvoicePayment.status_transitions.paid_at` 记录该款被支付的时间。`Invoice.status_transitions.paid_at` 另存为账单结清时间。旧版发票直接关联 PaymentIntent 的路径与一次性 Checkout 使用已绑定 Charge 的 Stripe BalanceTransaction 时间。Stripe 可将买家的 USD 扣款换汇入账。原订单金额来自已验证 Charge，换汇记录只提供有来源的时间。香港报表用 UTC+08:00 判断实际付款日。

一个持久化事务写入凭据、时间、订单、Stripe 事件标记、权限及通知。重复或乱序事件以 Stripe 对象身份和已存储状态决定如何处理。缺证可重试，原事件 ID 可在证据补齐后恢复。明确的账外标记、客户余额付款或拆分付款升级为待核对，告警包含经过签名验证的事件 ID。已有产品允许的外部支付方式在取得相同捕获证据后可正常入账。零额试用及已验证的零额业务保留原授权语义，无正额付款凭据。

历史订单保留原状态和权益。运营人员仍可检索旧单及退款。在正式运营接口中，没有已验证 live 凭据的旧单保留订单行，支付日期为空并带核验状态。补证核对同一对象、原金额和对象归属，只修原单凭据。已验证时间、交易身份和退款前的支付事实不可被较晚回执改写。管理员重新同步可为原单补证，也可在确认已绑定的失败续费后来实际付款时恢复同一订单。未付款的续费维持原状态。财务净额需另有经过验证的退款历史。

## 模拟数据生成规则

- 在临时本地数据目录或独立 PostgreSQL 测试库生成。测试事件签名、API 对象、用户和订单 ID 均使用虚构夹具，Stripe 请求由本地桩替代。DEV 模拟器生成 `demo` 类型的订单，运营支付记录排除该类型和历史本地模拟标记。
- 给每笔交易预先设定固定、可核对的金额、币种、时间、运行模式、归属及 Provider 对象 ID。重放用相同交易身份。独立收款使用独立 Charge 与 PaymentIntent。
- 覆盖无效签名、服务方未支付、错模式、异币、异额、异客户、授权未捕获、客户余额、账外、拆支付、跨香港午夜、重复和并发回执。对拒绝路径逐项检查订单、事件记录、权限和通知。补充原始证据后使用同一事件重试。
- 测试配置和凭据只用于测试环境。模拟用例即使经过真实本地 HTTP 路由和数据库也仍是模拟，单独记录其证据。此次验证使用代码夹具及隔离存储。Stripe 外部 Sandbox 实际交易与部署验证属于另外的验收步骤。

## Stripe 合约

- [Invoice Payment](https://docs.stripe.com/api/invoice-payment/object)
- [Invoice](https://docs.stripe.com/api/invoices/object)
- [Balance Transaction](https://docs.stripe.com/api/balance_transactions/object)
- [Webhook 事件顺序和重试](https://docs.stripe.com/webhooks#event-ordering)
