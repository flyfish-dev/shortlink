package server

import (
	"context"
	"database/sql"
	"encoding/base64"
	"errors"
	"io"
	"net/http"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"time"

	"ai-shortlink/internal/config"
	"ai-shortlink/internal/qrcode"
	"ai-shortlink/internal/store"
	"github.com/stripe/stripe-go/v87"
)

type paymentGateway struct {
	baseURL, signingSecret, appID, key string
	stripe                             *stripe.Client
	live                               bool
	http                               *http.Client
}

func secureURL(raw string) bool {
	u, err := url.Parse(raw)
	return err == nil && u.Scheme == "https" && u.Hostname() != "" && u.User == nil && !strings.Contains(raw, "\\")
}

func newPaymentGateway(c config.Config) *paymentGateway {
	g := &paymentGateway{http: &http.Client{Timeout: 12 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}}
	if !secureURL(c.BaseURL) || strings.ContainsAny(c.BaseURL, "?#") {
		return g
	}
	g.baseURL = strings.TrimRight(c.BaseURL, "/")
	if c.StripeKey != "" && c.StripeWebhookSecret != "" {
		g.stripe = stripe.NewClient(c.StripeKey)
		g.live = strings.HasPrefix(c.StripeKey, "sk_live_") || strings.HasPrefix(c.StripeKey, "rk_live_")
		g.signingSecret = c.StripeWebhookSecret
	}
	if id, err := strconv.ParseInt(c.H5AppID, 10, 64); err == nil && id > 0 && c.H5Key != "" {
		g.appID, g.key = strconv.FormatInt(id, 10), c.H5Key
	}
	return g
}

func (g *paymentGateway) methods() []string {
	methods := []string{}
	if g.stripe != nil {
		methods = append(methods, "stripe")
	}
	if g.key != "" {
		methods = append(methods, "wechat")
	}
	return methods
}

func (s *Server) paymentCheckout(w http.ResponseWriter, r *http.Request, ta *tenantRequestActor) {
	w.Header().Set("Cache-Control", "no-store")
	if !ta.canManageMembers() {
		writeJSON(w, 403, apiErr("forbidden", "仅工作空间所有者或管理员可管理支付"))
		return
	}
	var in struct {
		ID     int64  `json:"request_id"`
		Method string `json:"method"`
		Mobile bool   `json:"mobile"`
		Cancel bool   `json:"cancel"`
	}
	if !decodeBody(w, r, &in) {
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 20*time.Second)
	defer cancel()
	g := s.payments
	if !in.Cancel && !slices.Contains(g.methods(), in.Method) {
		writeJSON(w, 400, apiErr("payment_method", "此支付渠道暂不可用"))
		return
	}
	st := s.store()
	active, err := st.ActiveOrder(ctx, ta.Tenant.ID, in.ID)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		writeSaaSError(w, err)
		return
	}
	if active != nil && active.Status == "open" && !active.Expires.After(time.Now()) {
		// Reconcile only on explicit retry, never by polling the provider.
		if !g.confirmExpired(ctx, active) {
			writeSaaSError(w, store.ErrPaymentConflict)
			return
		}
		active.Status = "expired"
		if err = st.SettlePayment(ctx, *active); err != nil {
			writeSaaSError(w, err)
			return
		}
	}
	if in.Cancel {
		if err = st.CancelPlanRequest(ctx, ta.Tenant.ID, in.ID); err != nil {
			writeSaaSError(w, err)
			return
		}
		writeJSON(w, 200, map[string]any{"ok": true})
		return
	}
	provider := "h5zhifu"
	if in.Method == "stripe" {
		provider = "stripe"
	}
	o, err := st.ReservePayment(ctx, ta.Tenant.ID, in.ID, provider, in.Method)
	if err != nil {
		writeSaaSError(w, err)
		return
	}
	if o.Status == "creating" {
		if provider == "stripe" {
			err = g.stripeCheckout(ctx, o)
		} else {
			err = g.h5Checkout(ctx, o, in.Mobile)
		}
		if err == nil {
			err = st.SaveCheckout(ctx, o)
		}
		if err != nil {
			_ = st.AbandonCheckout(context.WithoutCancel(ctx), o.Number)
			writeJSON(w, 502, apiErr("checkout", "暂时无法发起支付，请稍后重试"))
			return
		}
	}
	var qr string
	if o.QR != "" {
		png, err := qrcode.StyledPNG(o.QR, qrcode.Options{Shape: "classic", Scale: 6, Border: 4}, nil)
		if err != nil {
			writeJSON(w, 502, apiErr("qr", "支付二维码不可用"))
			return
		}
		qr = "data:image/png;base64," + base64.StdEncoding.EncodeToString(png)
	}
	writeJSON(w, 200, map[string]any{"ok": true, "method": o.Method, "amount": o.Amount, "currency": o.Currency, "url": o.URL, "qr": qr, "expires_at": o.Expires})
}

func (s *Server) paymentNotification(w http.ResponseWriter, r *http.Request) {
	g := s.payments
	if s.store() == nil {
		w.WriteHeader(503)
		return
	}
	raw, err := io.ReadAll(http.MaxBytesReader(w, r.Body, 256<<10))
	if err != nil {
		w.WriteHeader(400)
		return
	}
	var event *store.PaymentOrder
	switch r.PathValue("provider") {
	case "stripe":
		if g.stripe == nil {
			w.WriteHeader(404)
			return
		}
		event, err = g.stripeEvent(raw, r.Header.Get("Stripe-Signature"))
	case "h5zhifu":
		if g.key == "" {
			w.WriteHeader(404)
			return
		}
		event, err = g.h5Event(raw, r.Header.Get("Content-Type"))
	default:
		w.WriteHeader(404)
		return
	}
	if err != nil {
		w.WriteHeader(400)
		return
	}
	if event != nil {
		if err = s.store().SettlePayment(r.Context(), *event); err != nil {
			if errors.Is(err, store.ErrNotFound) || errors.Is(err, store.ErrPaymentConflict) {
				w.WriteHeader(409)
			} else {
				w.WriteHeader(500)
			}
			return
		}
	}
	_, _ = io.WriteString(w, "success")
}
