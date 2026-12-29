-- Messages from the owner's WhatsApp, kept once each. Messages from other numbers are not saved.
CREATE TABLE whatsapp_messages (
  id               bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  message_id       text NOT NULL UNIQUE,
  message          jsonb NOT NULL,
  received_at      timestamptz NOT NULL DEFAULT now(),
  done_at          timestamptz,
  attempts         integer NOT NULL DEFAULT 0,
  next_attempt_at  timestamptz NOT NULL DEFAULT now(),
  last_error       text
);
CREATE INDEX whatsapp_messages_waiting ON whatsapp_messages (next_attempt_at) WHERE done_at IS NULL;

-- A stock change the owner asked for, waiting for Yes or No. Nothing changes until Yes.
CREATE TABLE stock_requests (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  message_id   text NOT NULL UNIQUE,
  kind         text NOT NULL CHECK (kind IN ('shop_sale', 'stock_in', 'undo')),
  sku          text NOT NULL,
  quantity     integer NOT NULL CHECK (quantity > 0),
  movement_id  bigint REFERENCES stock_movements (id),
  asked_at     timestamptz NOT NULL DEFAULT now(),
  answer       text CHECK (answer IN ('yes', 'no')),
  CHECK ((kind = 'undo') = (movement_id IS NOT NULL))
);

ALTER TABLE alerts ADD COLUMN sent_at timestamptz;
