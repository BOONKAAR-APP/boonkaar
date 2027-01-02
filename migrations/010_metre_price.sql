-- The owner now types the price of 1 metre of fabric. Until now it was the price of 10 cm.
-- Shopify keeps its own price for 10 cm, so no price there changes.
UPDATE new_products SET price = price * 10 WHERE category = 'fabric';
COMMENT ON COLUMN new_products.price IS 'In whole rupees: for one piece, or for 1 metre of fabric';
