package server

import (
	"context"
	"os"
	"testing"

	"ai-shortlink/internal/dbutil"
	"ai-shortlink/internal/store"
)

// This integration test needs an empty disposable schema. It never drops data.
func TestMySQLReviewAndBilling(t *testing.T) {
	dsn := os.Getenv("SHORTLINK_TEST_MYSQL_DSN")
	if dsn == "" {
		t.Skip("no disposable MySQL database configured")
	}
	ctx := context.Background()
	db, err := dbutil.Open(ctx, "mysql", dsn, "")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	var count int
	if err := db.QueryRowContext(ctx, "SELECT COUNT(*) FROM information_schema.tables WHERE table_schema=DATABASE()").Scan(&count); err != nil || count != 0 {
		t.Fatal("integration test requires an empty schema")
	}
	if err := dbutil.Migrate(ctx, db, "mysql"); err != nil {
		t.Fatal(err)
	}
	st := store.New(db, "mysql")
	admin := mustCreateAccount(t, st, "admin@example.org", "Admin", "admin")
	owner := mustCreateAccount(t, st, "owner@example.org", "Owner", "user")
	fx := authorizationFixture{st: st, owner: owner, admin: admin}
	req := startPaidRequest(t, fx)
	live := mustCreateLive(t, st, owner.ID, "review", "Test approval")
	item := mustCreateLiveItem(t, st, live.ID, "QR")
	if err := st.BindLiveQRToTenantAndReset(ctx, live.ID, req.TenantID, true); err != nil {
		t.Fatal(err)
	}
	if err := st.ReviewResourceTenant(ctx, req.TenantID, admin.ID, "live_qr", live.ID, "approve", "", true, 1); err != nil {
		t.Fatal(err)
	}
	if err := st.ReviewResourcePlatform(ctx, admin.ID, "live_qr", live.ID, "approve", "", true, 1); err != nil {
		t.Fatal(err)
	}
	approved, err := st.GetLiveQRItemByID(ctx, item.ID)
	if err != nil || approved.ApprovalStatus != "approved" {
		t.Fatalf("QR approval failed: %v", err)
	}
	o, err := st.ReservePayment(ctx, req.TenantID, req.ID, "h5zhifu", "wechat")
	if err != nil {
		t.Fatal(err)
	}
	o.QR, o.ProviderID = "weixin://example", "test-wechat"
	if err := st.SaveCheckout(ctx, o); err != nil {
		t.Fatal(err)
	}
	o.Status = "paid"
	for i := 0; i < 2; i++ {
		if err := st.SettlePayment(ctx, *o); err != nil {
			t.Fatal(err)
		}
	}
	checkPaidTerm(t, fx, req, "h5zhifu")
}
