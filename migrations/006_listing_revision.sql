-- Which revision of a listing's title and description the app last wrote to Shopify.
ALTER TABLE products ADD COLUMN listing_revision integer NOT NULL DEFAULT 1;
