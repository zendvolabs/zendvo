-- A user's activation entitlement is permanently tied to the first address
-- claimed. Expiring leases allow recovery after a process or network failure.
CREATE TABLE IF NOT EXISTS wallet_activations (
  user_id UUID PRIMARY KEY REFERENCES users(id),
  stellar_address TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'activated')),
  lease_expires_at TIMESTAMP NOT NULL,
  activated_at TIMESTAMP,
  transaction_hash TEXT
);
