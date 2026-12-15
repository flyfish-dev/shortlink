# 套餐、审批与收款

工作空间所有者或管理员在 **订阅与额度** 提交申请，平台管理员在 **审批中心 → 套餐申请** 核对申请人、现有用量、额度变化和本次报价。驳回须填写原因。审批与收款是两步：免费套餐获批即生效；付费套餐获批后显示「待支付」，在收到正确的支付回调前不变更权限。

| 套餐 | 每期价格（人民币） | 成员 | 短链 | 活码 | 每条短链目标 | 月访问量 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Free | 0 | 3 | 100 | 20 | 3 | 10,000 |
| Pro | 49 | 10 | 2,000 | 300 | 20 | 500,000 |
| Business | 199 | 50 | 20,000 | 3,000 | 100 | 5,000,000 |
| Enterprise | 599 | 不限 | 不限 | 不限 | 不限 | 不限 |

- 默认价如上。平台管理员可在 **订阅与额度** 点击套餐旁的铅笔调整价格。申请按提交时的分币报价结算，调价只影响新申请。Free 始终免费。
- 付费套餐为一次性预付 30 天，不自动扣费。同套餐续期从未过期的原到期日顺延，换套餐则替换原权益，剩余天数不折抵。预付到期后按 Free 执行配额，不删除数据，不改动旧的人工授权。
- 每个工作空间只能有一个待审或待付款申请。订单有效时只能继续原订单，不能重复开单或撤回。到期后由用户重试触发渠道状态核对，未确认关闭时不会开启另一笔订单。

## 部署

默认启动时自动迁移。MySQL / MariaDB 先应用 `005_review_stages.sql` 扩展审批状态，再由 `007_payments.sql` 创建报价和订单表；SQLite 只需新增的 `007_payments.sql`。升级会将默认零价的 Enterprise 改为 599 元，并按升级时的价格为未处理申请生成报价。核对现有定制价格后再上线。

通过部署环境或密钥管理服务注入变量，重启短链服务。不要把密钥写入前端、源码、示例或日志。渠道可独立启用，不需要配置另一渠道。

| 变量 | 用途 |
| --- | --- |
| `APP_BASE_URL` | 固定的公网 HTTPS 站点根地址，如 `https://s.example.org`，不带查询或片段。缺失或非 HTTPS 时不开放支付。 |
| `SHORTLINK_STRIPE_SECRET_KEY` | Stripe 服务端密钥。未指定时读取 `STRIPE_SECRET_KEY`。 |
| `SHORTLINK_STRIPE_WEBHOOK_SECRET` | **短链回调端点专属**签名密钥，不复用其他站点的 Webhook 密钥。 |
| `SHORTLINK_H5ZHIFU_APP_ID` | H5Zhifu 应用 ID，可复用 `H5ZHIFU_APP_ID`。 |
| `SHORTLINK_H5ZHIFU_KEY` | H5Zhifu 签名密钥，可复用 `H5ZHIFU_KEY`。 |

### Stripe

创建本站的 `POST /api/payments/stripe/notify` 事件端点，使用与当前 stripe-go SDK 对应的 API 版本 `2026-11-18.endive`，订阅以下事件：

- `checkout.session.completed`
- `checkout.session.async_payment_succeeded`
- `checkout.session.async_payment_failed`
- `checkout.session.expired`

反向代理须保留原始请求体与 `Stripe-Signature`。测试和正式环境的 API 密钥、事件端点和签名密钥应分别配置。仅将同一环境中匹配订单、会话、金额和币种的已付款事件用于开通；浏览器成功页、取消页或未到账的会话均不授予权益。参考 [回调验签](https://docs.stripe.com/webhooks/signature) 和 [Checkout 履约](https://docs.stripe.com/checkout/fulfillment)。

**支付宝仅通过 Stripe 托管收银台提供。** 在 [Stripe 支付方式设置](https://dashboard.stripe.com/settings/payment_methods) 启用 Alipay 后，Checkout 根据账号、币种与客户条件动态展示。本站不单独展示支付宝按钮，未开通时不作可用承诺。[Stripe 支付宝接入说明](https://docs.stripe.com/payments/alipay/accept-a-payment?payment-ui=checkout)

### H5Zhifu

只使用微信支付。桌面走 [Native 扫码](https://h5zhifu.com/doc/api/native.html)，移动端走 [H5 跳转](https://h5zhifu.com/doc/api/h5.html)。每笔下单传入本站的 `POST /api/payments/h5zhifu/notify`，不要覆盖其他应用的回调。服务端校验签名、应用、订单号、交易号、金额及微信渠道，事务提交后才返回 `success`。见 [回调规范](https://h5zhifu.com/doc/api/notify.html)。

## 验证

```sh
go test ./internal/server -run 'Test(Stripe|H5|Payment|PriceChange|Prepaid|Subscription|SuperAdmin|SavedBundle)' -count=1
```

自动测试使用本地模拟渠道和签名回调，不会创建真实订单。上线前请用独立测试环境核对渠道展示、回调可达性及到账后的套餐有效期。重复回调不应叠加权益；未收到回调时先核对渠道记录和投递日志，避免重复支付。

可选的 `TestMySQLReviewAndBilling` 需将 `SHORTLINK_TEST_MYSQL_DSN` 指向一次性空库，使用项目支持的 `mysql_native_password`。它验证迁移、联审、到账去重与续费，会写入测试数据，不要指向已有业务库。
