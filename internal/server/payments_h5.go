package server

import (
	"bytes"
	"context"
	"crypto/md5"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"io"
	"mime"
	"net/http"
	"net/url"
	"sort"
	"strconv"
	"strings"
	"time"

	"ai-shortlink/internal/store"
)

// H5Zhifu requires the original field names and decimal strings in ASCII order.
func h5Signature(fields map[string]string, key string) string {
	parts := make([]string, 0, len(fields))
	for k, v := range fields {
		if k != "sign" && strings.TrimSpace(v) != "" {
			parts = append(parts, k)
		}
	}
	sort.Strings(parts)
	for i, k := range parts {
		parts[i] = k + "=" + fields[k]
	}
	digest := md5.Sum([]byte(strings.Join(parts, "&") + "&key=" + key))
	return strings.ToUpper(hex.EncodeToString(digest[:]))
}

type h5Response struct {
	Code int `json:"code"`
	Data struct {
		Trade   string `json:"trade_no"`
		CodeURL string `json:"code_url"`
		JumpURL string `json:"jump_url"`
		Expires string `json:"expire_time"`
		List    []struct {
			Status string `json:"trade_status"`
			Trade  string `json:"trade_no"`
			Order  string `json:"out_trade_no"`
		} `json:"list"`
	} `json:"data"`
}

func (g *paymentGateway) h5Post(ctx context.Context, path string, fields map[string]string) (*h5Response, error) {
	fields["app_id"] = g.appID
	fields["sign"] = h5Signature(fields, g.key)
	values := map[string]any{}
	for k, v := range fields {
		if k == "app_id" || k == "amount" {
			values[k] = json.Number(v)
		} else {
			values[k] = v
		}
	}
	data, err := json.Marshal(values)
	if err != nil {
		return nil, err
	}
	req, err := http.NewRequestWithContext(ctx, "POST", "https://open.h5zhifu.com/api/"+path, bytes.NewReader(data))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/json")
	res, err := g.http.Do(req)
	if err != nil {
		return nil, err
	}
	defer res.Body.Close()
	var response h5Response
	if res.StatusCode != 200 || json.NewDecoder(io.LimitReader(res.Body, 64<<10)).Decode(&response) != nil || response.Code != 200 {
		return nil, store.ErrPaymentConflict
	}
	return &response, nil
}

func (g *paymentGateway) h5Checkout(ctx context.Context, o *store.PaymentOrder, mobile bool) error {
	if o.Method != "wechat" {
		return store.ErrPaymentConflict
	}
	path := "native"
	if mobile {
		path = "h5"
	}
	response, err := g.h5Post(ctx, path, map[string]string{
		"out_trade_no": o.Number, "attach": o.Number, "pay_type": o.Method, "amount": strconv.FormatInt(o.Amount, 10),
		"description": "Shortlink 30 days", "notify_url": g.baseURL + "/api/payments/h5zhifu/notify",
	})
	if err != nil {
		return err
	}
	data := response.Data
	o.ProviderID = data.Trade
	if mobile {
		if !secureURL(data.JumpURL) {
			return store.ErrPaymentConflict
		}
		o.URL = data.JumpURL
	} else {
		o.QR = data.CodeURL
	}
	o.Expires, err = time.ParseInLocation("2006-01-02 15:04:05", data.Expires, time.FixedZone("CST", 8*3600))
	o.Expires = o.Expires.Local()
	return err
}

func (g *paymentGateway) confirmExpired(ctx context.Context, o *store.PaymentOrder) bool {
	if o.Provider == "stripe" && g.stripe != nil {
		session, err := g.stripe.V1CheckoutSessions.Retrieve(ctx, o.ProviderID, nil)
		return err == nil && session.ID == o.ProviderID && session.Status == "expired" && session.PaymentStatus == "unpaid"
	}
	if o.Provider != "h5zhifu" || g.key == "" {
		return false
	}
	result, err := g.h5Post(ctx, "query", map[string]string{"trade_no": o.ProviderID})
	if err != nil || len(result.Data.List) != 1 {
		return false
	}
	record := result.Data.List[0]
	return record.Trade == o.ProviderID && record.Order == o.Number && record.Status == "closed"
}

func (g *paymentGateway) h5Event(body []byte, contentType string) (*store.PaymentOrder, error) {
	fields := map[string]string{}
	format, _, _ := mime.ParseMediaType(contentType)
	switch format {
	case "application/json":
		decoder := json.NewDecoder(bytes.NewReader(body))
		decoder.UseNumber()
		var data map[string]any
		if decoder.Decode(&data) != nil || decoder.Decode(new(any)) != io.EOF {
			return nil, store.ErrPaymentConflict
		}
		for k, v := range data {
			switch x := v.(type) {
			case string:
				fields[k] = x
			case json.Number:
				fields[k] = x.String()
			case nil:
			default:
				return nil, store.ErrPaymentConflict
			}
		}
	case "application/x-www-form-urlencoded":
		form, err := url.ParseQuery(string(body))
		if err != nil {
			return nil, err
		}
		for k, vs := range form {
			if len(vs) != 1 {
				return nil, store.ErrPaymentConflict
			}
			fields[k] = vs[0]
		}
	default:
		return nil, store.ErrPaymentConflict
	}
	if subtle.ConstantTimeCompare([]byte(h5Signature(fields, g.key)), []byte(strings.ToUpper(fields["sign"]))) != 1 || fields["app_id"] != g.appID || fields["in_trade_no"] == "" || fields["trade_no"] == "" || fields["pay_time"] == "" || fields["out_trade_no"] == "" || fields["attach"] != fields["out_trade_no"] {
		return nil, store.ErrPaymentConflict
	}
	if fields["pay_type"] != "wechat" {
		return nil, store.ErrPaymentConflict
	}
	if status := fields["trade_status"]; status != "" && status != "paid" && status != "success" {
		return nil, store.ErrPaymentConflict
	}
	amount, err := strconv.ParseInt(fields["amount"], 10, 64)
	if err != nil || amount <= 0 {
		return nil, store.ErrPaymentConflict
	}
	return &store.PaymentOrder{Number: fields["out_trade_no"], ProviderID: fields["trade_no"], Provider: "h5zhifu", Method: fields["pay_type"], Amount: amount, Currency: "CNY", Status: "paid"}, nil
}
