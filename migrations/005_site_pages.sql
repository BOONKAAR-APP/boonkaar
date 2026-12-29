-- What the app last wrote to each information page of the website.
CREATE TABLE site_pages (
  name text PRIMARY KEY,
  -- A fingerprint of the approved words, so the same words are never written twice
  -- and a change the owner makes in Shopify stays.
  written_hash text NOT NULL,
  -- What was in Shopify before the app's last change, in case it is needed again.
  replaced_body text,
  written_at timestamptz NOT NULL DEFAULT now()
);
