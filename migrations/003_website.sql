-- Set once, when an approved product is put on the website. A product the owner hides later stays hidden.
ALTER TABLE products ADD COLUMN put_on_website_at timestamptz;
