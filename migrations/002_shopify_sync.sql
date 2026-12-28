-- Filled in when a size is listed on Shopify. Unlisted sizes are never synchronised.
ALTER TABLE variants ADD COLUMN shopify_inventory_item_id text UNIQUE;

-- Every alert received from Shopify, kept once each and worked through in order.
CREATE TABLE incoming_events (
  id               bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  webhook_id       text NOT NULL UNIQUE,
  topic            text NOT NULL,
  payload          jsonb NOT NULL,
  received_at      timestamptz NOT NULL DEFAULT now(),
  done_at          timestamptz,
  attempts         integer NOT NULL DEFAULT 0,
  next_attempt_at  timestamptz NOT NULL DEFAULT now(),
  last_error       text
);
CREATE INDEX incoming_events_waiting ON incoming_events (next_attempt_at) WHERE done_at IS NULL;

-- Stock changes waiting to be sent to Shopify. Saved together with the ledger line.
CREATE TABLE shopify_pushes (
  id               bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  reference        text NOT NULL UNIQUE,
  variant_id       bigint NOT NULL REFERENCES variants (id),
  change           integer NOT NULL CHECK (change <> 0),
  -- Shopify ignores a repeat that carries the same key.
  idempotency_key  uuid NOT NULL DEFAULT gen_random_uuid(),
  created_at       timestamptz NOT NULL DEFAULT now(),
  done_at          timestamptz,
  attempts         integer NOT NULL DEFAULT 0,
  next_attempt_at  timestamptz NOT NULL DEFAULT now(),
  last_error       text
);
CREATE INDEX shopify_pushes_waiting ON shopify_pushes (next_attempt_at) WHERE done_at IS NULL;

-- Things the owner must look at, in plain words.
CREATE TABLE alerts (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  reference    text NOT NULL UNIQUE,
  message      text NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  resolved_at  timestamptz
);
