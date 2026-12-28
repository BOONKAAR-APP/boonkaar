CREATE TABLE products (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  code        text NOT NULL UNIQUE CHECK (code ~ '^BK-[0-9]{3,}$'),
  name        text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);

-- One row per size. A single-size saree uses the product code as its SKU.
CREATE TABLE variants (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  product_id  bigint NOT NULL REFERENCES products (id),
  sku         text NOT NULL UNIQUE CHECK (sku ~ '^BK-[0-9]{3,}(-[A-Z0-9]+)?$'),
  size        text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (product_id, size)
);

CREATE TABLE stock_levels (
  variant_id  bigint PRIMARY KEY REFERENCES variants (id),
  available   integer NOT NULL DEFAULT 0 CHECK (available >= 0)
);

CREATE TABLE stock_movements (
  id                 bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  variant_id         bigint NOT NULL REFERENCES variants (id),
  source             text NOT NULL CHECK (source IN (
                       'stock_in', 'shop_sale', 'online_sale', 'online_cancel',
                       'return_good', 'damaged', 'correction', 'undo')),
  -- The WhatsApp message ID, Shopify order line ID, and so on.
  reference          text NOT NULL CHECK (reference <> ''),
  previous_quantity  integer NOT NULL,
  change             integer NOT NULL CHECK (change <> 0),
  new_quantity       integer NOT NULL CHECK (new_quantity >= 0),
  undoes_id          bigint UNIQUE REFERENCES stock_movements (id),
  created_at         timestamptz NOT NULL DEFAULT now(),
  CHECK (new_quantity = previous_quantity + change),
  CHECK ((source = 'undo') = (undoes_id IS NOT NULL)),
  UNIQUE (variant_id, source, reference)
);

-- The ledger is permanent: mistakes are fixed by adding a line, not editing one.
CREATE FUNCTION refuse_ledger_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'stock_movements lines cannot be changed or deleted';
END $$;

CREATE TRIGGER stock_movements_permanent
  BEFORE UPDATE OR DELETE ON stock_movements
  FOR EACH ROW EXECUTE FUNCTION refuse_ledger_change();
