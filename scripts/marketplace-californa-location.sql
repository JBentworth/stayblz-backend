-- Idempotent display-data correction for marketplace locations spelled Californa.
-- Not applied by deploy. Run only after an owner asks. A second run updates 0 rows.

update public.marketplace_listings
   set location = regexp_replace(location, 'Californa', 'California', 'gi'),
       updated_at = now()
 where location ~* 'Californa';
