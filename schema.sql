CREATE TABLE IF NOT EXISTS hospitals (
  id SERIAL PRIMARY KEY,
  name TEXT NOT NULL,
  slug TEXT UNIQUE NOT NULL,
  pin_code TEXT NOT NULL DEFAULT '1234',
  wallet_balance NUMERIC(10, 2) NOT NULL DEFAULT 5000.00,
  created_at TIMESTAMP DEFAULT NOW()
);

ALTER TABLE hospitals
ADD COLUMN IF NOT EXISTS pin_code TEXT NOT NULL DEFAULT '1234';

CREATE TABLE IF NOT EXISTS op_queue (
  id SERIAL PRIMARY KEY,
  hospital_id INT REFERENCES hospitals(id) ON DELETE CASCADE,
  token_number INT NOT NULL,
  patient_name TEXT NOT NULL,
  phone TEXT NOT NULL,
  problem_note TEXT NOT NULL,
  scheduled_time TIMESTAMP NOT NULL,
  status TEXT NOT NULL DEFAULT 'WAITING',
  called_at TIMESTAMP,
  created_at TIMESTAMP DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS wallet_ledger (
  id SERIAL PRIMARY KEY,
  hospital_id INT REFERENCES hospitals(id) ON DELETE CASCADE,
  queue_id INT REFERENCES op_queue(id) ON DELETE SET NULL,
  amount NUMERIC(10, 2) NOT NULL,
  reason TEXT NOT NULL,
  created_at TIMESTAMP DEFAULT NOW()
);

INSERT INTO hospitals (name, slug, pin_code, wallet_balance)
VALUES ('City Care Hospital', 'city-hospital', '1234', 5000.00)
ON CONFLICT (slug) DO NOTHING;
