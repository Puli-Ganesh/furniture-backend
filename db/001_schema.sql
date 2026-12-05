BEGIN;

CREATE SCHEMA IF NOT EXISTS furniture_ops;

CREATE TABLE IF NOT EXISTS furniture_ops.branches (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code text NOT NULL UNIQUE CHECK (code ~ '^[A-Z0-9-]{2,16}$'),
  name text NOT NULL CHECK (length(trim(name)) BETWEEN 1 AND 100),
  address text NOT NULL DEFAULT '',
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS furniture_ops.staff (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  username text NOT NULL UNIQUE CHECK (username ~ '^[a-z0-9._-]{3,50}$'),
  name text NOT NULL,
  password_hash text NOT NULL,
  role text NOT NULL CHECK (role IN ('admin','manager')),
  branch_id uuid REFERENCES furniture_ops.branches(id),
  active boolean NOT NULL DEFAULT true,
  permissions jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(permissions) = 'object'),
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((role = 'admin' AND branch_id IS NULL) OR (role = 'manager' AND branch_id IS NOT NULL))
);

CREATE TABLE IF NOT EXISTS furniture_ops.sessions (
  token_hash text PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES furniture_ops.staff(id) ON DELETE CASCADE,
  expires_at timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS sr_session_user_idx ON furniture_ops.sessions(user_id);
CREATE INDEX IF NOT EXISTS sr_session_expiry_idx ON furniture_ops.sessions(expires_at);

CREATE TABLE IF NOT EXISTS furniture_ops.login_limits (
  bucket text PRIMARY KEY,
  attempts integer NOT NULL,
  expires_at timestamptz NOT NULL
);

CREATE TABLE IF NOT EXISTS furniture_ops.products (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  qr_id uuid NOT NULL UNIQUE DEFAULT gen_random_uuid(),
  sku text NOT NULL UNIQUE,
  name text NOT NULL,
  model text NOT NULL,
  size text NOT NULL,
  category text NOT NULL DEFAULT '',
  description text NOT NULL DEFAULT '',
  cost numeric(14,2) NOT NULL DEFAULT 0 CHECK (cost >= 0),
  price numeric(14,2) NOT NULL DEFAULT 0 CHECK (price >= 0),
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS sr_products_name_idx ON furniture_ops.products(lower(name));

CREATE TABLE IF NOT EXISTS furniture_ops.stock (
  product_id uuid NOT NULL REFERENCES furniture_ops.products(id),
  branch_id uuid NOT NULL REFERENCES furniture_ops.branches(id),
  quantity integer NOT NULL CHECK (quantity >= 0),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(product_id, branch_id)
);
CREATE INDEX IF NOT EXISTS sr_stock_branch_idx ON furniture_ops.stock(branch_id, product_id);

CREATE TABLE IF NOT EXISTS furniture_ops.transfers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  product_id uuid NOT NULL REFERENCES furniture_ops.products(id),
  origin_id uuid NOT NULL REFERENCES furniture_ops.branches(id),
  destination_id uuid NOT NULL REFERENCES furniture_ops.branches(id),
  quantity integer NOT NULL CHECK (quantity > 0),
  status text NOT NULL DEFAULT 'planned' CHECK (status IN ('planned','shipped','received','cancelled')),
  note text NOT NULL DEFAULT '',
  created_by uuid NOT NULL REFERENCES furniture_ops.staff(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  shipped_at timestamptz,
  received_at timestamptz,
  CHECK (origin_id <> destination_id)
);
CREATE INDEX IF NOT EXISTS sr_transfer_origin_idx ON furniture_ops.transfers(origin_id, status);
CREATE INDEX IF NOT EXISTS sr_transfer_destination_idx ON furniture_ops.transfers(destination_id, status);

CREATE TABLE IF NOT EXISTS furniture_ops.movements (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  product_id uuid NOT NULL REFERENCES furniture_ops.products(id),
  branch_id uuid NOT NULL REFERENCES furniture_ops.branches(id),
  kind text NOT NULL CHECK (kind IN ('opening','receipt','dispatch','sale','return','transfer_out','transfer_in')),
  quantity integer NOT NULL CHECK (quantity <> 0),
  unit_price numeric(14,2) NOT NULL DEFAULT 0 CHECK (unit_price >= 0),
  unit_cost numeric(14,2) NOT NULL DEFAULT 0 CHECK (unit_cost >= 0),
  note text NOT NULL DEFAULT '',
  transfer_id uuid REFERENCES furniture_ops.transfers(id),
  actor_id uuid NOT NULL REFERENCES furniture_ops.staff(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((kind IN ('opening','receipt','return','transfer_in') AND quantity > 0)
      OR (kind IN ('dispatch','sale','transfer_out') AND quantity < 0)),
  CHECK ((kind IN ('transfer_out','transfer_in')) = (transfer_id IS NOT NULL)),
  UNIQUE(transfer_id, kind)
);
CREATE INDEX IF NOT EXISTS sr_movements_branch_time_idx ON furniture_ops.movements(branch_id, created_at DESC);
CREATE INDEX IF NOT EXISTS sr_movements_time_idx ON furniture_ops.movements(created_at DESC);

CREATE TABLE IF NOT EXISTS furniture_ops.commands (
  user_id uuid NOT NULL REFERENCES furniture_ops.staff(id),
  request_id uuid NOT NULL,
  fingerprint text NOT NULL,
  result jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(user_id, request_id)
);

COMMIT;
