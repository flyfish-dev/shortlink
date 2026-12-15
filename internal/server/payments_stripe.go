package server

import (
	"context"
	"encoding/json"
	"strings"
	"time"

	"ai-shortlink/internal/store"
	"github.com/stripe/stripe-go/v87"
	"github.com/stripe/stripe-go/v87/webhook"
)

func (g *paymentGateway) stripeCheckout(ctx context.Context, o *store.PaymentOrder) error {
	// A stable, per-order suffix also keeps retries identical.
	suffix := strings.Map(func(r rune) rune {
		if r >= '0' && r <= '9' {
			return 'g' + r - '0'
		}
		return r
	}, o.Number[2:10])
	// Let Checkout offer eligible methods (including Alipay) from the Stripe Dashboard.
	params := &stripe.CheckoutSessionCreateParams{
		AdaptivePricing:       &stripe.CheckoutSessionCreateAdaptivePricingParams{Enabled: stripe.Bool(false)},
		ClientReferenceID:     stripe.String(o.Number),
		IntegrationIdentifier: stripe.String("shortlink_" + suffix),
		Mode:                  stripe.String("payment"),
		SuccessURL:            stripe.String(g.baseURL + "/admin?billing=return"),
		CancelURL:             stripe.String(g.baseURL + "/admin?billing=cancel"),
		ExpiresAt:             stripe.Int64(time.Now().Add(time.Hour).Unix()),
		Metadata:              map[string]string{"shortlink_order": o.Number},
		LineItems: []*stripe.CheckoutSessionCreateLineItemParams{{
			Quantity: stripe.Int64(1),
			PriceData: &stripe.CheckoutSessionCreateLineItemPriceDataParams{
				Currency: stripe.String(strings.ToLower(o.Currency)), UnitAmount: stripe.Int64(o.Amount),
				ProductData: &stripe.CheckoutSessionCreateLineItemPriceDataProductDataParams{Name: stripe.String("Shortlink " + o.Plan + " / 30 days")},
			},
		}},
	}
	params.SetIdempotencyKey(o.Number)
	session, err := g.stripe.V1CheckoutSessions.Create(ctx, params)
	if err != nil {
		return err
	}
	if !secureURL(session.URL) || session.Livemode != g.live || session.AmountTotal != o.Amount || !strings.EqualFold(string(session.Currency), o.Currency) {
		return store.ErrPaymentConflict
	}
	o.ProviderID, o.URL, o.Expires = session.ID, session.URL, time.Unix(session.ExpiresAt, 0)
	return nil
}

func (g *paymentGateway) stripeEvent(raw []byte, sig string) (*store.PaymentOrder, error) {
	event, err := webhook.ConstructEvent(raw, sig, g.signingSecret)
	if err != nil {
		return nil, err
	}
	switch event.Type {
	case "checkout.session.completed", "checkout.session.async_payment_succeeded", "checkout.session.expired", "checkout.session.async_payment_failed":
	default:
		return nil, nil
	}
	var session stripe.CheckoutSession
	if event.Data == nil || json.Unmarshal(event.Data.Raw, &session) != nil {
		return nil, store.ErrPaymentConflict
	}
	if session.Metadata["shortlink_order"] == "" {
		return nil, nil
	}
	if session.ClientReferenceID != session.Metadata["shortlink_order"] || session.Mode != "payment" || session.ID == "" || event.Livemode != g.live || session.Livemode != g.live {
		return nil, store.ErrPaymentConflict
	}
	o := &store.PaymentOrder{Number: session.ClientReferenceID, Provider: "stripe", Method: "stripe", ProviderID: session.ID, Amount: session.AmountTotal, Currency: strings.ToUpper(string(session.Currency))}
	switch event.Type {
	case "checkout.session.expired":
		o.Status = "expired"
	case "checkout.session.async_payment_failed":
		o.Status = "failed"
	default:
		if session.PaymentStatus == "paid" {
			o.Status = "paid"
		} else if session.PaymentStatus == "unpaid" && event.Type == "checkout.session.completed" {
			o.Status = "processing"
		} else {
			return nil, store.ErrPaymentConflict
		}
	}
	return o, nil
}
