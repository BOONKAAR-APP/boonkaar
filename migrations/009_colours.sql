-- The same design in other colours. Every colour is its own product, with its own photos, price and stock.
ALTER TABLE products
  ADD COLUMN colour text NOT NULL DEFAULT '',
  -- Products with the same value are shown together. Only a label, so any product can leave.
  ADD COLUMN design uuid,
  -- What the website was last told about this product's colours, so a change is sent once.
  ADD COLUMN colours_sent text;
UPDATE products p SET colour = n.colour FROM new_products n WHERE n.code = p.code;

-- The product this one is another colour of, chosen before it is added.
ALTER TABLE new_products ADD COLUMN same_as text REFERENCES products (code);
