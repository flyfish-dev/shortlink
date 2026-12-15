package store

import (
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/hex"
	"errors"
	"time"
)

type PaymentOrder struct {
	Number, Provider, Method, ProviderID, URL, QR, Status string
	RequestID, Amount                                     int64
	Currency, Plan                                        string
	Expires                                               time.Time
}

const orderSQL = `SELECT o.order_no,o.request_id,o.provider,o.method,COALESCE(o.provider_id,''),o.status,COALESCE(o.checkout_url,''),COALESCE(o.qr_text,''),o.expires_at,q.amount,q.currency,p.name
FROM payment_orders o JOIN subscription_quotes q ON q.request_id=o.request_id
JOIN subscription_change_requests r ON r.id=q.request_id JOIN plans p ON p.id=r.to_plan_id`

func scanOrder(row *sql.Row) (*PaymentOrder, error) {
	var o PaymentOrder
	if err := row.Scan(&o.Number, &o.RequestID, &o.Provider, &o.Method, &o.ProviderID, &o.Status, &o.URL, &o.QR, &o.Expires, &o.Amount, &o.Currency, &o.Plan); err != nil {
		return nil, err
	}
	return &o, nil
}

func (s *Store) ActiveOrder(ctx context.Context, tenantID, requestID int64) (*PaymentOrder, error) {
	return scanOrder(s.db.QueryRowContext(ctx, orderSQL+" WHERE r.tenant_id=? AND o.request_id=? AND o.active_guard='active'", tenantID, requestID))
}

// Reserve one checkout per approved quote. Network calls never hold a database lock.
func (s *Store) ReservePayment(ctx context.Context, tenantID, requestID int64, provider, method string) (*PaymentOrder, error) {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	req, err := scanSubscriptionRequest(tx.QueryRowContext(ctx, subscriptionRequestSelectSQL+" WHERE r.tenant_id=? AND r.id=?"+s.lockSuffix(), tenantID, requestID))
	if err != nil {
		return nil, err
	}
	if req.Status != "awaiting_payment" || req.Amount <= 0 || req.Currency != "CNY" {
		return nil, ErrPaymentConflict
	}
	active, err := scanOrder(tx.QueryRowContext(ctx, orderSQL+" WHERE o.request_id=? AND o.active_guard='active'"+s.lockSuffix(), requestID))
	if err == nil {
		if active.Status == "open" && active.Method == method && active.Provider == provider {
			return active, nil
		}
		if active.Status != "creating" || active.Expires.After(now()) {
			return nil, ErrPaymentConflict
		}
		if _, err = tx.ExecContext(ctx, "UPDATE payment_orders SET status='failed',active_guard=NULL WHERE order_no=?", active.Number); err != nil {
			return nil, err
		}
	} else if !errors.Is(err, sql.ErrNoRows) {
		return nil, err
	}
	var id [15]byte
	if _, err = rand.Read(id[:]); err != nil {
		return nil, err
	}
	order := &PaymentOrder{Number: "SL" + hex.EncodeToString(id[:]), RequestID: requestID, Provider: provider, Method: method, Amount: req.Amount, Currency: req.Currency, Plan: req.ToPlan, Status: "creating", Expires: now().Add(time.Minute)}
	if _, err = tx.ExecContext(ctx, "INSERT INTO payment_orders(order_no,request_id,provider,method,status,active_guard,expires_at) VALUES(?,?,?,?,?,'active',?)", order.Number, requestID, provider, method, order.Status, order.Expires); err != nil {
		return nil, err
	}
	return order, tx.Commit()
}

func (s *Store) SaveCheckout(ctx context.Context, o *PaymentOrder) error {
	if o.ProviderID == "" || (o.URL == "" && o.QR == "") || !o.Expires.After(now()) {
		return ErrPaymentConflict
	}
	result, err := s.db.ExecContext(ctx, `UPDATE payment_orders SET status='open',provider_id=?,checkout_url=?,qr_text=?,expires_at=?,updated_at=? WHERE order_no=? AND status='creating'`, o.ProviderID, o.URL, o.QR, o.Expires, now(), o.Number)
	if err != nil {
		return err
	}
	if n, _ := result.RowsAffected(); n != 1 {
		return ErrPaymentConflict
	}
	return nil
}

func (s *Store) AbandonCheckout(ctx context.Context, number string) error {
	_, err := s.db.ExecContext(ctx, "UPDATE payment_orders SET status='failed',active_guard=NULL,updated_at=? WHERE order_no=? AND status='creating'", now(), number)
	return err
}

func (s *Store) CancelPlanRequest(ctx context.Context, tenantID, id int64) error {
	result, err := s.db.ExecContext(ctx, `UPDATE subscription_change_requests SET status='cancelled',pending_guard=NULL,updated_at=?
 WHERE tenant_id=? AND id=? AND status IN ('pending','awaiting_payment') AND NOT EXISTS
 (SELECT 1 FROM payment_orders WHERE request_id=? AND active_guard='active' AND (status<>'creating' OR expires_at>?))`, now(), tenantID, id, id, now())
	if err != nil {
		return err
	}
	if n, _ := result.RowsAffected(); n != 1 {
		return ErrPaymentConflict
	}
	return nil
}

// Only a verified provider notification can consume a quote. Order, request and
// entitlement are committed together, including when deliveries are retried.
func (s *Store) SettlePayment(ctx context.Context, event PaymentOrder) error {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	order, err := scanOrder(tx.QueryRowContext(ctx, orderSQL+" WHERE o.order_no=?"+s.lockSuffix(), event.Number))
	if errors.Is(err, sql.ErrNoRows) {
		return ErrNotFound
	}
	if err != nil {
		return err
	}
	if order.Number != event.Number || order.Provider != event.Provider || order.ProviderID == "" || order.ProviderID != event.ProviderID || order.Amount != event.Amount || order.Currency != event.Currency || order.Method != event.Method {
		return ErrPaymentConflict
	}
	if order.Status == "paid" || order.Status == event.Status {
		return nil
	}
	if (order.Status != "open" && order.Status != "processing") || (event.Status != "paid" && event.Status != "failed" && event.Status != "expired" && event.Status != "processing") {
		return ErrPaymentConflict
	}
	if event.Status == "processing" {
		_, err = tx.ExecContext(ctx, "UPDATE payment_orders SET status='processing',updated_at=? WHERE order_no=?", now(), order.Number)
		if err != nil {
			return err
		}
		return tx.Commit()
	}
	if _, err = tx.ExecContext(ctx, "UPDATE payment_orders SET status=?,active_guard=NULL,checkout_url=NULL,qr_text=NULL,updated_at=? WHERE order_no=?", event.Status, now(), order.Number); err != nil {
		return err
	}
	if event.Status != "paid" {
		return tx.Commit()
	}
	req, err := scanSubscriptionRequest(tx.QueryRowContext(ctx, subscriptionRequestSelectSQL+" WHERE r.id=?"+s.lockSuffix(), order.RequestID))
	if err != nil {
		return err
	}
	if req.Status != "awaiting_payment" {
		return ErrPaymentConflict
	}
	sub, err := effectiveSubscription(ctx, tx, req.TenantID, s.lockSuffix())
	if err != nil {
		return err
	}
	start := now()
	end := start
	if sub.PlanID == req.ToPlanID && sub.CurrentPeriodEnd != nil && sub.CurrentPeriodEnd.After(start) {
		end = *sub.CurrentPeriodEnd
	}
	end = end.AddDate(0, 0, 30)
	if _, err = tx.ExecContext(ctx, `UPDATE tenant_subscriptions SET plan_id=?,status='active',provider=?,current_period_start=?,current_period_end=?,trial_ends_at=NULL,cancel_at_period_end=0,updated_at=? WHERE tenant_id=?`, req.ToPlanID, order.Provider, start, end, start, req.TenantID); err != nil {
		return err
	}
	if _, err = tx.ExecContext(ctx, `UPDATE subscription_change_requests SET status='approved',pending_guard=NULL,updated_at=? WHERE id=?`, start, req.ID); err != nil {
		return err
	}
	return tx.Commit()
}
