-- Products the owner types in on the shop page. Nothing goes to Shopify until the owner approves the preview.
CREATE TABLE new_products (
  id           uuid PRIMARY KEY,
  -- Raised by every edit, so an approval counts only for the preview the owner really saw.
  version      integer NOT NULL DEFAULT 1,
  state        text NOT NULL DEFAULT 'draft'
                 CHECK (state IN ('draft', 'adding', 'failed', 'hidden', 'on_website')),
  category     text NOT NULL,
  title        text NOT NULL,
  included     text NOT NULL,
  fabric       text NOT NULL,
  colour       text NOT NULL,
  details      text NOT NULL,
  price        integer,
  sizes        jsonb NOT NULL,
  -- Given at approval. The two choices are a hidden draft or a product customers can see.
  code         text UNIQUE,
  show         boolean NOT NULL DEFAULT false,
  approved_at  timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now(),
  CHECK ((state = 'draft') = (code IS NULL))
);

CREATE TABLE new_product_photos (
  product_id  uuid NOT NULL REFERENCES new_products (id) ON DELETE CASCADE,
  position    integer NOT NULL,
  photo       bytea NOT NULL,
  PRIMARY KEY (product_id, position)
);
