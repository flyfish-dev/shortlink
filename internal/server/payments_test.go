package server

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"

	"ai-shortlink/internal/config"
	"ai-shortlink/internal/model"
	"ai-shortlink/internal/store"
	"github.com/stripe/stripe-go/v87"
	"github.com/stripe/stripe-go/v87/webhook"
)

type checkoutTransport func(*http.Request) (*http.Response, error)

func (f checkoutTransport) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func startPaidRequest(t *testing.T, fx authorizationFixture) *model.SubscriptionChangeRequest {
	t.Helper()
	ctx := context.Background()
	tenant, _, err := fx.st.EnsurePersonalTenant(ctx, fx.owner.ID)
	if err != nil {
		t.Fatal(err)
	}
	plans, err := fx.st.ListPlans(ctx, false)
	if err != nil {
		t.Fatal(err)
	}
	var pro model.Plan
	for _, p := range plans {
		if p.Code == "pro" {
			pro = p
		}
		if p.Code == "enterprise" && p.PriceMonthlyCents != 59900 {
			t.Fatal("incorrect enterprise price")
		}
	}
	req, err := fx.st.RequestPlanChange(ctx, tenant.ID, fx.owner.ID, pro.ID, "test")
	if err != nil {
		t.Fatal(err)
	}
	if _, err = fx.st.ReservePayment(ctx, tenant.ID, req.ID, "stripe", "stripe"); err == nil {
		t.Fatal("unapproved payment")
	}
	pro.PriceMonthlyCents = 5100
	if _, err = fx.st.UpdatePlan(ctx, pro.ID, pro); err != nil {
		t.Fatal(err)
	}
	req, err = fx.st.ReviewSubscriptionRequest(ctx, req.ID, fx.admin.ID, "approve", "")
	if err != nil || req.Status != "awaiting_payment" || req.Amount != 4900 {
		t.Fatalf("quote changed: %+v %v", req, err)
	}
	if _, err = fx.st.RequestPlanChange(ctx, tenant.ID, fx.owner.ID, pro.ID, ""); err == nil {
		t.Fatal("duplicate request allowed")
	}
	return req
}

const checkoutPath = "/api/admin/saas/subscription/checkout"

func TestStripeCheckoutAndSignedAsyncPayment(t *testing.T) {
	fx := newAuthorizationFixture(t)
	req := startPaidRequest(t, fx)
	g := newPaymentGateway(config.Config{BaseURL: "https://short.example", StripeKey: "fixture", StripeWebhookSecret: "test-signing-secret"})
	fx.srv.payments = g
	var order string
	client := &http.Client{Transport: checkoutTransport(func(r *http.Request) (*http.Response, error) {
		if err := r.ParseForm(); err != nil {
			t.Fatal(err)
		}
		order = r.PostForm.Get("client_reference_id")
		for key := range r.PostForm {
			if strings.HasPrefix(key, "payment_method_types") {
				t.Fatal("Stripe Checkout should use Dashboard payment methods")
			}
		}
		if r.URL.Path != "/v1/checkout/sessions" || r.PostForm.Get("line_items[0][price_data][unit_amount]") != "4900" || r.PostForm.Get("line_items[0][price_data][currency]") != "cny" || order == "" || r.Header.Get("Idempotency-Key") != order || r.PostForm.Get("metadata[shortlink_order]") != order || r.PostForm.Get("mode") != "payment" || r.PostForm.Get("success_url") != "https://short.example/admin?billing=return" {
			t.Fatal("incorrect checkout payload")
		}
		data := fmt.Sprintf(`{"id":"cs_example","url":"https://checkout.stripe.com/example","expires_at":%d,"currency":"cny","amount_total":4900}`, time.Now().Add(time.Hour).Unix())
		return &http.Response{StatusCode: 200, Header: make(http.Header), Body: io.NopCloser(strings.NewReader(data))}, nil
	})}
	g.stripe = stripe.NewClient("fixture", stripe.WithBackends(stripe.NewBackends(client)))
	payload := fmt.Sprintf(`{"request_id":%d,"method":"stripe"}`, req.ID)
	requireStatus(t, authzRequest(t, fx.handler, "POST", checkoutPath, payload, fx.adminCookies), 404)
	requireStatus(t, authzRequest(t, fx.handler, "POST", checkoutPath, payload, fx.ownerCookies), 200)
	requireStatus(t, authzRequest(t, fx.handler, "POST", checkoutPath, fmt.Sprintf(`{"request_id":%d,"cancel":true}`, req.ID), fx.ownerCookies), 409)
	notify := func(kind, status, secret, session string, amount int, want int) {
		raw := fmt.Sprintf(`{"object":"event","api_version":"%s","type":"checkout.session.%s","data":{"object":{"id":"%s","mode":"payment","payment_status":"%s","metadata":{"shortlink_order":"%s"},"client_reference_id":"%s","amount_total":%d,"currency":"cny"}}}`, stripe.APIVersion, kind, session, status, order, order, amount)
		signed := webhook.GenerateTestSignedPayload(&webhook.UnsignedPayload{Payload: []byte(raw), Secret: secret})
		r := httptest.NewRequest("POST", "/api/payments/stripe/notify", strings.NewReader(raw))
		r.Header.Set("Stripe-Signature", signed.Header)
		w := httptest.NewRecorder()
		fx.handler.ServeHTTP(w, r)
		requireStatus(t, w, want)
	}
	notify("completed", "paid", "wrong", "cs_example", 4900, 400)
	notify("completed", "paid", g.signingSecret, "cs_example", 1, 409)
	notify("completed", "paid", g.signingSecret, "cs_other", 4900, 409)
	notify("completed", "unpaid", g.signingSecret, "cs_example", 4900, 200)
	sub, err := fx.st.GetTenantSubscription(context.Background(), req.TenantID)
	if err != nil || sub.PlanCode != "free" {
		t.Fatal("unpaid checkout activated plan")
	}
	for i := 0; i < 2; i++ {
		notify("async_payment_succeeded", "paid", g.signingSecret, "cs_example", 4900, 200)
	}
	checkPaidTerm(t, fx, req, "stripe")
}

func checkPaidTerm(t *testing.T, fx authorizationFixture, req *model.SubscriptionChangeRequest, provider string) {
	t.Helper()
	ctx := context.Background()
	sub, err := fx.st.GetTenantSubscription(ctx, req.TenantID)
	if err != nil || sub.PlanCode != "pro" || sub.Provider != provider || sub.CurrentPeriodEnd == nil || !sub.CurrentPeriodStart.AddDate(0, 0, 30).Equal(*sub.CurrentPeriodEnd) {
		t.Fatalf("incorrect term %+v %v", sub, err)
	}
	paid, err := fx.st.GetSubscriptionRequest(ctx, req.ID)
	if err != nil || paid.Status != "approved" {
		t.Fatalf("request not settled: %+v", paid)
	}
	renewal, err := fx.st.RequestPlanChange(ctx, req.TenantID, fx.owner.ID, req.ToPlanID, "renew")
	if err != nil || renewal.Amount != 5100 {
		t.Fatalf("renewal quote: %+v %v", renewal, err)
	}
	if _, err = fx.st.ReviewSubscriptionRequest(ctx, renewal.ID, fx.admin.ID, "approve", ""); err != nil {
		t.Fatal(err)
	}
	o, err := fx.st.ReservePayment(ctx, req.TenantID, renewal.ID, "stripe", "stripe")
	if err != nil {
		t.Fatal(err)
	}
	o.URL, o.ProviderID = "https://checkout.stripe.com/renew", "cs_renew"
	if err = fx.st.SaveCheckout(ctx, o); err != nil {
		t.Fatal(err)
	}
	o.Status = "paid"
	if err = fx.st.SettlePayment(ctx, *o); err != nil {
		t.Fatal(err)
	}
	renewed, err := fx.st.GetTenantSubscription(ctx, req.TenantID)
	if err != nil || !renewed.CurrentPeriodEnd.Equal(sub.CurrentPeriodEnd.AddDate(0, 0, 30)) {
		t.Fatal("renewal lost remaining time")
	}
}

func TestH5CheckoutAndNotification(t *testing.T) {
	for _, mobile := range []bool{false, true} {
		t.Run(fmt.Sprint("mobile=", mobile), func(t *testing.T) {
			fx := newAuthorizationFixture(t)
			req := startPaidRequest(t, fx)
			g := newPaymentGateway(config.Config{BaseURL: "https://short.example", H5AppID: "123", H5Key: "fixture"})
			fx.srv.payments = g
			if methods := g.methods(); len(methods) != 1 || methods[0] != "wechat" {
				t.Fatal("H5Zhifu must only offer WeChat Pay")
			}
			var number string
			calls := 0
			g.http.Transport = checkoutTransport(func(r *http.Request) (*http.Response, error) {
				calls++
				data := map[string]any{}
				if err := json.NewDecoder(r.Body).Decode(&data); err != nil {
					t.Fatal(err)
				}
				path := "/api/native"
				if mobile {
					path = "/api/h5"
				}
				number = fmt.Sprint(data["out_trade_no"])
				if r.URL.Path != path || data["pay_type"] != "wechat" || data["amount"] != float64(4900) || data["app_id"] != float64(123) || data["notify_url"] != "https://short.example/api/payments/h5zhifu/notify" || data["attach"] != number || len(number) != 32 {
					t.Fatal("invalid H5 checkout request")
				}
				expires := time.Now().In(time.FixedZone("CST", 8*3600)).Add(time.Hour).Format("2006-01-02 15:04:05")
				res := fmt.Sprintf(`{"code":200,"data":{"trade_no":"txn01","code_url":"weixin://example","jump_url":"https://pay.example/test","expire_time":"%s"}}`, expires)
				return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(res))}, nil
			})
			blocked := fmt.Sprintf(`{"request_id":%d,"method":"alipay","mobile":%t}`, req.ID, mobile)
			requireStatus(t, authzRequest(t, fx.handler, "POST", checkoutPath, blocked, fx.ownerCookies), 400)
			payload := fmt.Sprintf(`{"request_id":%d,"method":"wechat","mobile":%t}`, req.ID, mobile)
			for i := 0; i < 2; i++ {
				rr := authzRequest(t, fx.handler, "POST", checkoutPath, payload, fx.ownerCookies)
				requireStatus(t, rr, 200)
				if mobile != strings.Contains(rr.Body.String(), "pay.example") || mobile == strings.Contains(rr.Body.String(), "data:image/png") {
					t.Fatal("checkout presentation mismatch")
				}
			}
			if calls != 1 {
				t.Fatal("checkout was duplicated")
			}
			fields := map[string]string{"app_id": "123", "out_trade_no": number, "trade_no": "txn01", "in_trade_no": "wechat123", "pay_time": "2026-01-01 08:00:00", "attach": number, "amount": "4900", "pay_type": "wechat", "sign": "wrong"}
			send := func(want int) {
				var body string
				kind := "application/json"
				if mobile {
					kind = "application/x-www-form-urlencoded"
					form := url.Values{}
					for k, v := range fields {
						form.Set(k, v)
					}
					body = form.Encode()
				} else {
					raw, _ := json.Marshal(fields)
					body = string(raw)
				}
				r := httptest.NewRequest("POST", "/api/payments/h5zhifu/notify", strings.NewReader(body))
				r.Header.Set("Content-Type", kind)
				w := httptest.NewRecorder()
				fx.handler.ServeHTTP(w, r)
				requireStatus(t, w, want)
				if want == 200 && w.Body.String() != "success" {
					t.Fatal("wrong notification response")
				}
			}
			send(400)
			fields["pay_type"] = "alipay"
			fields["sign"] = h5Signature(fields, g.key)
			send(400)
			fields["pay_type"] = "wechat"
			fields["amount"] = "4901"
			fields["sign"] = h5Signature(fields, g.key)
			send(409)
			fields["amount"] = "4900"
			fields["sign"] = h5Signature(fields, g.key)
			send(200)
			send(200)
			checkPaidTerm(t, fx, req, "h5zhifu")
		})
	}
}

func TestPaymentWithdrawalAndBoundaries(t *testing.T) {
	fx := newAuthorizationFixture(t)
	req := startPaidRequest(t, fx)
	ctx := context.Background()
	fx.srv.payments = newPaymentGateway(config.Config{BaseURL: "http://localhost:8080", StripeKey: "fixture", StripeWebhookSecret: "fixture"})
	if len(fx.srv.payments.methods()) != 0 {
		t.Fatal("insecure checkout enabled")
	}
	if _, err := fx.st.UpsertTenantMember(ctx, req.TenantID, fx.other.ID, "member", "active"); err != nil {
		t.Fatal(err)
	}
	r := httptest.NewRequest("POST", checkoutPath, strings.NewReader(fmt.Sprintf(`{"request_id":%d,"cancel":true}`, req.ID)))
	for _, c := range authzCookies(t, fx.srv, fx.st, fx.other) {
		r.AddCookie(c)
	}
	r.Header.Set("X-Tenant-ID", fmt.Sprint(req.TenantID))
	w := httptest.NewRecorder()
	fx.handler.ServeHTTP(w, r)
	requireStatus(t, w, 403)
	if err := fx.st.CancelPlanRequest(ctx, req.TenantID, req.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := fx.st.ReservePayment(ctx, req.TenantID, req.ID, "stripe", "stripe"); err != store.ErrPaymentConflict {
		t.Fatal("withdrawn request can pay")
	}
}

func TestPriceChangeRequiresPlatformAdminAndCurrentPrice(t *testing.T) {
	fx := newAuthorizationFixture(t)
	req := startPaidRequest(t, fx)
	path := fmt.Sprintf("/api/admin/saas/platform/plans/%d", req.ToPlanID)
	const body = `{"previous_cents":5100,"price_cents":5900}`
	requireStatus(t, authzRequest(t, fx.handler, http.MethodPatch, path, body, fx.ownerCookies), 403)
	requireStatus(t, authzRequest(t, fx.handler, http.MethodPatch, path, body, fx.adminCookies), 200)
	requireStatus(t, authzRequest(t, fx.handler, http.MethodPatch, path, body, fx.adminCookies), 409)
	requireStatus(t, authzRequest(t, fx.handler, http.MethodPatch, path, `{"previous_cents":5900,"price_cents":0}`, fx.adminCookies), 409)
	free := fmt.Sprintf("/api/admin/saas/platform/plans/%d", req.FromPlanID)
	requireStatus(t, authzRequest(t, fx.handler, http.MethodPatch, free, `{"previous_cents":0,"price_cents":100}`, fx.adminCookies), 409)
	original, err := fx.st.GetSubscriptionRequest(context.Background(), req.ID)
	if err != nil || original.Amount != 4900 {
		t.Fatal("existing quote changed")
	}
}

func TestPrepaidExpiryAndManualGrants(t *testing.T) {
	fx := newAuthorizationFixture(t)
	ctx := context.Background()
	req := startPaidRequest(t, fx)
	for _, provider := range []string{"stripe", "h5zhifu", "manual"} {
		_, err := fx.st.DB().ExecContext(ctx, "UPDATE tenant_subscriptions SET provider=?,plan_id=?,current_period_end=? WHERE tenant_id=?", provider, req.ToPlanID, time.Now().Add(-time.Hour), req.TenantID)
		if err != nil {
			t.Fatal(err)
		}
		sub, err := fx.st.GetTenantSubscription(ctx, req.TenantID)
		if err != nil {
			t.Fatal(err)
		}
		if provider == "manual" {
			if sub.PlanCode != "pro" || sub.CurrentPeriodEnd == nil {
				t.Fatal("manual grant changed")
			}
			continue
		}
		if sub.PlanCode != "free" || sub.CurrentPeriodEnd != nil {
			t.Fatalf("%s not reset", provider)
		}
		if err := fx.st.CheckTenantQuota(ctx, req.TenantID, "short_links", 100); !errors.Is(err, store.ErrQuotaExceeded) {
			t.Fatalf("free quota not applied: %v", err)
		}
		if err := fx.st.CheckTenantQuota(ctx, req.TenantID, "short_links", 1); err != nil {
			t.Fatal(err)
		}
	}
}
