-- Fabric only: what one metre weighs in grams, so the courier gets the right parcel weight.
ALTER TABLE new_products ADD COLUMN metre_grams integer;
