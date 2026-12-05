-- ─────────────────────────────────────────────────────────────────────────────
--  Per-category VAT rate (2026-12-05)
--
--  Catalogue prices stay VAT-inclusive and unchanged. This column decides only
--  how much of each price is VAT: the cart's VAT line, the checkout's Stripe
--  tax rate per line, and how delivery VAT is split for a mixed cart.
--
--  Cyprus: fish food keeps the 5% reduced rate. Water conditioners ("Water
--  Preparations") and equipment ("Filters & Equipment") take the 19% standard
--  rate (owner decision). The column default is the standard rate, so a new
--  category is never under-taxed by accident; set it per category in
--  Admin > Categories.
-- ─────────────────────────────────────────────────────────────────────────────

alter table public.categories
  add column if not exists vat_percentage numeric(5,2) not null default 19
    constraint categories_vat_percentage_range check (vat_percentage >= 0 and vat_percentage < 100);

comment on column public.categories.vat_percentage is
  'VAT rate (%) contained in the VAT-inclusive prices of this category''s products. Mirrored by the checkout edge function and src/lib/pricing.ts.';

-- Fish food and supplements: 5% reduced rate (unchanged from before).
update public.categories
   set vat_percentage = 5
 where slug in ('discus-food', 'color-enhancers', 'fry-growth', 'supplements');

-- Water conditioners and equipment: 19% standard rate.
update public.categories
   set vat_percentage = 19
 where slug in ('preparations', 'equipment');
