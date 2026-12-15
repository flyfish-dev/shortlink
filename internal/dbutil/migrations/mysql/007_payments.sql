UPDATE plans SET price_monthly_cents=59900 WHERE code='enterprise' AND price_monthly_cents=0 AND currency='CNY';

CREATE TABLE IF NOT EXISTS subscription_quotes (
  request_id BIGINT NOT NULL PRIMARY KEY,
  amount BIGINT NOT NULL,
  currency VARCHAR(16) NOT NULL,
  FOREIGN KEY (request_id) REFERENCES subscription_change_requests(id) ON DELETE CASCADE
) ENGINE=InnoDB;

INSERT INTO subscription_quotes(request_id,amount,currency)
SELECT r.id,p.price_monthly_cents,p.currency FROM subscription_change_requests r
JOIN plans p ON p.id=r.to_plan_id
WHERE r.status='pending' AND NOT EXISTS (SELECT 1 FROM subscription_quotes q WHERE q.request_id=r.id);

CREATE TABLE IF NOT EXISTS payment_orders (
  order_no VARCHAR(32) NOT NULL PRIMARY KEY,
  request_id BIGINT NOT NULL,
  provider VARCHAR(16) NOT NULL,
  method VARCHAR(16) NOT NULL,
  provider_id VARCHAR(255) NULL,
  checkout_url TEXT NULL,
  qr_text TEXT NULL,
  status VARCHAR(16) NOT NULL,
  active_guard VARCHAR(16) NULL,
  expires_at DATETIME NOT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (request_id, active_guard),
  UNIQUE (provider, provider_id),
  FOREIGN KEY (request_id) REFERENCES subscription_change_requests(id)
) ENGINE=InnoDB;
