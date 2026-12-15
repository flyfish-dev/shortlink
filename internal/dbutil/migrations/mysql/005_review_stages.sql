ALTER TABLE short_links MODIFY COLUMN approval_status VARCHAR(32) NOT NULL DEFAULT 'tenant_pending';
ALTER TABLE live_qrs MODIFY COLUMN approval_status VARCHAR(32) NOT NULL DEFAULT 'tenant_pending';
ALTER TABLE live_qr_items MODIFY COLUMN approval_status VARCHAR(32) NOT NULL DEFAULT 'tenant_pending';
