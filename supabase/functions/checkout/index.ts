import Stripe from 'npm:stripe@17'
import { createClient } from 'npm:@supabase/supabase-js@2'

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
}

const stripe = new Stripe(Deno.env.get('STRIPE_SECRET_KEY')!)

// ─────────────────────────────────────────────────────────────────────────
//  Delivery is driven entirely by the admin-managed shipping_zones /
//  shipping_methods tables — the same records the owner edits in Admin >
//  Shipping and that the storefront reads (src/lib/shipping.ts). This mirrors
//  that exact resolution server-side so the charge always matches the cart.
// ─────────────────────────────────────────────────────────────────────────

const WORLDWIDE = 'WORLDWIDE'
// Packaging weight added to the net product weight for the billable UPS weight.
// Must match PACKAGING_TARE_GRAMS in src/lib/shipping.ts so the charge equals the cart.
const PACKAGING_TARE_GRAMS = 250

// ─────────────────────────────────────────────────────────────────────────
//  Invoicing
//
//  Stripe renders the invoice PDF and its emails in the *customer's*
//  preferred_locales, which it otherwise infers from the buyer's browser —
//  that is how invoices ended up in Russian. Pinning the locale on the
//  customer (and on Checkout itself) keeps every invoice in English.
//
//  Stripe also prints a tax line only when the line items carry a tax rate.
//  Catalog prices already include VAT (see src/lib/pricing.ts), so the rates
//  are registered as *inclusive*: the totals do not change, but the invoice
//  shows "VAT (5% inclusive)" / "VAT (19% inclusive)" with the contained
//  amounts instead of leaving the customer to work them out.
// ─────────────────────────────────────────────────────────────────────────

const INVOICE_LOCALE = 'en'
// Each product's VAT rate comes from its category (categories.vat_percentage):
// 5% reduced rate for fish food, 19% standard rate for water conditioners and
// equipment. A product without a category takes the standard rate.
// Keep in sync with STANDARD_VAT_PERCENT in src/lib/pricing.ts.
const STANDARD_VAT_PERCENT = 19
// The seller's own VAT number, printed under the company address on every
// invoice. Keep in sync with COMPANY.vatNumber in src/i18n/legal.ts — an edge
// function cannot import from the client bundle. It ends in the LETTER "O".
const COMPANY_VAT_NUMBER = 'CY60329173O'
// Country of the virtual IBAN Stripe gives bank-transfer buyers (DE, FR, IE or
// NL). Any of them is a normal SEPA transfer for a Cyprus bank customer. The
// money is paid out to the company's Bank of Cyprus account with the usual
// Stripe payouts.
const BANK_TRANSFER_COUNTRY = Deno.env.get('BANK_TRANSFER_COUNTRY') ?? 'IE'

const vatTaxRateIds = new Map<number, string>()
let cachedAccountTaxId: string | null = null

/** The Cyprus VAT-inclusive Stripe tax rate for a percentage, looked up once and then reused. */
async function getVatTaxRateId(percent: number): Promise<string | null> {
  const cached = vatTaxRateIds.get(percent)
  if (cached) return cached
  try {
    // Tax rates are immutable in Stripe, so each percentage is its own record:
    // match on the exact percentage rather than on a fixed id.
    const existing = await stripe.taxRates.list({ active: true, inclusive: true, limit: 100 })
    const match = existing.data.find(
      (r) => Number(r.percentage) === percent && r.country === 'CY',
    )
    const id =
      match?.id ??
      (
        await stripe.taxRates.create({
          display_name: 'VAT',
          description: `Cyprus VAT ${percent}%`,
          jurisdiction: 'Cyprus',
          country: 'CY',
          percentage: percent,
          inclusive: true,
          tax_type: 'vat',
        })
      ).id
    vatTaxRateIds.set(percent, id)
    return id
  } catch (err) {
    // Never block a sale on this: worst case the invoice loses its VAT line.
    console.error('[checkout] VAT tax rate unavailable:', percent, err)
    return null
  }
}

/** An amount (VAT-inclusive, in cents) and the VAT rate inside it. */
interface VatLine {
  amountCents: number
  vatPercent: number
}

/**
 * Split the delivery charge between the VAT rates of the goods, in proportion
 * to the goods' value at each rate (delivery takes the rate of what it carries).
 * The last part takes the rounding remainder. Mirrors splitShippingByVat in
 * src/lib/pricing.ts, so the cart shows the same VAT that is charged here.
 */
function splitShippingByVat(goods: VatLine[], shippingCents: number): VatLine[] {
  if (shippingCents <= 0) return []
  const byRate = new Map<number, number>()
  for (const line of goods) {
    byRate.set(line.vatPercent, (byRate.get(line.vatPercent) ?? 0) + line.amountCents)
  }
  const rates = [...byRate.keys()].sort((a, b) => a - b)
  const goodsTotal = [...byRate.values()].reduce((sum, v) => sum + v, 0)
  if (rates.length === 0 || goodsTotal <= 0) {
    return [{ amountCents: shippingCents, vatPercent: STANDARD_VAT_PERCENT }]
  }
  let left = shippingCents
  return rates
    .map((rate, i) => {
      const part =
        i === rates.length - 1
          ? left
          : Math.round((shippingCents * (byRate.get(rate) ?? 0)) / goodsTotal)
      left -= part
      return { amountCents: part, vatPercent: rate }
    })
    .filter((part) => part.amountCents > 0)
}

/**
 * VAT contained in VAT-inclusive lines after a discount spread over them by
 * value (as Stripe spreads an amount-off coupon), rounded per line as Stripe
 * rounds each line's tax. Mirrors includedVatCents in src/lib/pricing.ts. The
 * invoice's own figures come from Stripe.
 */
function includedVatCents(lines: VatLine[], discountCents: number): number {
  const gross = lines.reduce((sum, l) => sum + l.amountCents, 0)
  if (gross <= 0) return 0
  const kept = Math.max(0, gross - discountCents) / gross
  return lines.reduce((sum, l) => {
    const net = Math.round(l.amountCents * kept)
    return sum + Math.round((net * l.vatPercent) / (100 + l.vatPercent))
  }, 0)
}

/** A product's VAT rate from its embedded category (standard rate without one). */
function productVatPercent(categories: unknown): number {
  const category = (Array.isArray(categories) ? categories[0] : categories) as
    | { vat_percentage: number | string | null }
    | null
    | undefined
  return category?.vat_percentage != null ? Number(category.vat_percentage) : STANDARD_VAT_PERCENT
}

/**
 * The seller's VAT registration, held on the Stripe account itself and quoted on
 * each invoice via `account_tax_ids`. Without it the invoice showed the company
 * name and address but no VAT number, which an EU VAT invoice is expected to
 * carry. Registered once and then reused.
 */
async function getAccountTaxId(): Promise<string | null> {
  if (cachedAccountTaxId) return cachedAccountTaxId
  const configured = Deno.env.get('STRIPE_ACCOUNT_TAX_ID')
  if (configured) {
    cachedAccountTaxId = configured
    return cachedAccountTaxId
  }
  try {
    // `self` means the account making the request, as opposed to a connected
    // account or a customer.
    const existing = await stripe.taxIds.list({ owner: { type: 'self' }, limit: 100 })
    const match = existing.data.find((t) => t.value === COMPANY_VAT_NUMBER)
    cachedAccountTaxId =
      match?.id ??
      (
        await stripe.taxIds.create({
          type: 'eu_vat',
          value: COMPANY_VAT_NUMBER,
          owner: { type: 'self' },
        })
      ).id
    return cachedAccountTaxId
  } catch (err) {
    // Never block a sale on this: worst case the invoice loses the VAT number.
    console.error('[checkout] account tax id unavailable:', err)
    return null
  }
}

/**
 * Reuse (or create) the buyer's Stripe customer with English pinned, so the
 * generated invoice is never rendered in whatever language their browser
 * happens to be set to. The checkout phone is stored on the customer too:
 * the invoice's "Bill to" block prints the customer's phone, and Checkout
 * itself never collects one. Returns null when Stripe is unreachable, in
 * which case checkout falls back to plain `customer_email`.
 */
async function resolveCustomerId(email: string, phone: string): Promise<string | null> {
  try {
    const { data } = await stripe.customers.list({ email, limit: 1 })
    const existing = data[0]
    if (!existing) {
      const created = await stripe.customers.create({
        email,
        phone,
        preferred_locales: [INVOICE_LOCALE],
      })
      return created.id
    }
    const locales = existing.preferred_locales ?? []
    const update: Stripe.CustomerUpdateParams = {}
    if (locales.length !== 1 || locales[0] !== INVOICE_LOCALE) {
      update.preferred_locales = [INVOICE_LOCALE]
    }
    // Latest checkout wins, so the invoice carries the number given for this order.
    if (existing.phone !== phone) update.phone = phone
    if (Object.keys(update).length > 0) {
      await stripe.customers.update(existing.id, update)
    }
    return existing.id
  } catch (err) {
    console.error('[checkout] customer lookup failed:', err)
    return null
  }
}

interface ZoneRow {
  id: string
  name: string
  countries: string[]
  is_active: boolean
  is_domestic: boolean
  over_kg_cents: number | null
}
interface MethodRow {
  id: string
  zone_id: string
  name: string
  price_cents: number
  free_over_cents: number | null
  free_under_grams: number | null
  over_weight_price_cents: number | null
  is_office_pickup: boolean
  is_active: boolean
  sort_order: number
}
interface TierRow {
  zone_id: string
  max_weight_grams: number
  price_cents: number
}

/** Active zone serving a country; empty-countries zone is the worldwide fallback. */
function resolveZone(zones: ZoneRow[], country: string): ZoneRow | null {
  const code = (country ?? '').trim().toUpperCase()
  const active = zones.filter((z) => z.is_active)
  if (code && code !== WORLDWIDE) {
    const specific = active.find((z) => z.countries.some((c) => c.toUpperCase() === code))
    if (specific) return specific
  }
  return active.find((z) => z.countries.length === 0) ?? null
}

/** Weight-based price for a non-domestic zone from its rate tiers (mirrors the cart). */
function weightBasedCost(zone: ZoneRow, tiers: TierRow[], grams: number): number | null {
  const zoneTiers = tiers
    .filter((t) => t.zone_id === zone.id)
    .sort((a, b) => a.max_weight_grams - b.max_weight_grams)
  if (zoneTiers.length === 0) return null
  const covering = zoneTiers.find((t) => grams <= t.max_weight_grams)
  if (covering) return covering.price_cents
  const top = zoneTiers[zoneTiers.length - 1]
  const overKg = Math.ceil((grams - top.max_weight_grams) / 1000)
  return top.price_cents + overKg * (zone.over_kg_cents ?? 0)
}

/** Recompute the delivery line for a country + chosen method straight from the DB. */
async function resolveShipping(
  supabase: ReturnType<typeof createClient>,
  country: string,
  methodId: string | undefined,
  netGrams: number,
  shipmentGrams: number,
): Promise<
  { cents: number; name: string; methodId: string; officePickup: boolean } | { error: string }
> {
  const [zonesRes, methodsRes, tiersRes] = await Promise.all([
    supabase
      .from('shipping_zones')
      .select('id, name, countries, is_active, is_domestic, over_kg_cents')
      .eq('is_active', true),
    supabase
      .from('shipping_methods')
      .select('id, zone_id, name, price_cents, free_over_cents, free_under_grams, over_weight_price_cents, is_office_pickup, is_active, sort_order')
      .eq('is_active', true),
    supabase.from('shipping_rate_tiers').select('zone_id, max_weight_grams, price_cents'),
  ])
  const zone = resolveZone((zonesRes.data ?? []) as unknown as ZoneRow[], country)
  if (!zone) return { error: 'We do not ship to this destination yet.' }
  const zoneMethods = ((methodsRes.data ?? []) as unknown as MethodRow[])
    .filter((m) => m.zone_id === zone.id)
    .sort((a, b) => a.sort_order - b.sort_order || a.price_cents - b.price_cents)
  if (zoneMethods.length === 0)
    return { error: 'No delivery option is available for this destination.' }
  // Honour the customer's pick, but only if it's a valid method for the zone.
  const chosen =
    (methodId ? zoneMethods.find((m) => m.id === methodId) : undefined) ?? zoneMethods[0]

  // Domestic (Cyprus / AKIS) prices by net product weight: free under the method's
  // threshold (office-to-office), a flat over-weight fee, or a plain flat price
  // (home delivery). UPS zones bill by billable weight. No amount-based free shipping.
  let cents: number
  if (zone.is_domestic) {
    if (chosen.free_under_grams != null) {
      cents =
        netGrams <= chosen.free_under_grams
          ? 0
          : chosen.over_weight_price_cents ?? chosen.price_cents
    } else {
      cents = chosen.price_cents
    }
  } else {
    const tiers = (tiersRes.data ?? []) as unknown as TierRow[]
    const cost = weightBasedCost(zone, tiers, shipmentGrams)
    if (cost == null)
      return { error: 'No delivery rate is available for this destination.' }
    cents = cost
  }
  // Office pickup is an AKIS (domestic) option only; UPS always goes to an address.
  const officePickup = zone.is_domestic && chosen.is_office_pickup === true
  return { cents, name: chosen.name, methodId: chosen.id, officePickup }
}

/** Trimmed string field from the request body, capped so metadata stays small. */
function text(value: unknown, max = 200): string {
  return typeof value === 'string' ? value.trim().slice(0, max) : ''
}

const BILLING_FIELDS = [
  'company', 'vatNumber', 'registrationNumber', 'contactName', 'phone', 'email',
  'address1', 'address2', 'city', 'state', 'postalCode', 'country',
]
const CONTACT_FIELDS = ['fullName', 'email', 'phone']

/**
 * Copies each non-empty field of `source` to its own metadata key
 * `<prefix>_<field>`. Stripe caps every metadata value at 500 characters, so
 * one JSON value per group could overflow on a long company name or address;
 * single fields capped at 300 cannot. The webhook reads them back by prefix.
 */
function putFields(
  metadata: Record<string, string>,
  prefix: string,
  source: unknown,
  fields: readonly string[],
) {
  if (!source || typeof source !== 'object') return
  for (const field of fields) {
    const value = text((source as Record<string, unknown>)[field], 300)
    if (value) metadata[`${prefix}_${field}`] = value
  }
}

interface CouponRow {
  id: string
  code: string
  discount_type: 'percent' | 'fixed'
  value: number
  min_order_cents: number
  max_redemptions: number | null
  times_redeemed: number
  starts_at: string | null
  expires_at: string | null
  is_active: boolean
}

/**
 * Look up a coupon and decide whether it applies to the given subtotal.
 * Returns the discount in cents (capped at the subtotal) plus a reason when invalid.
 */
async function evaluateCoupon(
  supabase: ReturnType<typeof createClient>,
  rawCode: string,
  subtotalCents: number,
): Promise<{ valid: boolean; discountCents: number; code?: string; message?: string }> {
  const code = (rawCode ?? '').trim().toUpperCase()
  if (!code) return { valid: false, discountCents: 0, message: 'Enter a coupon code.' }

  const { data, error } = await supabase
    .from('coupons')
    .select(
      'id, code, discount_type, value, min_order_cents, max_redemptions, times_redeemed, starts_at, expires_at, is_active',
    )
    .eq('code', code)
    .maybeSingle()

  if (error) return { valid: false, discountCents: 0, message: 'Could not check coupon.' }
  const c = data as CouponRow | null
  if (!c || !c.is_active) return { valid: false, discountCents: 0, message: 'This coupon code is not valid.' }

  const now = Date.now()
  if (c.starts_at && new Date(c.starts_at).getTime() > now)
    return { valid: false, discountCents: 0, message: 'This coupon is not active yet.' }
  if (c.expires_at && new Date(c.expires_at).getTime() < now)
    return { valid: false, discountCents: 0, message: 'This coupon has expired.' }
  if (c.max_redemptions != null && c.times_redeemed >= c.max_redemptions)
    return { valid: false, discountCents: 0, message: 'This coupon has reached its limit.' }
  if (subtotalCents < (c.min_order_cents ?? 0))
    return {
      valid: false,
      discountCents: 0,
      message: `Minimum order of €${((c.min_order_cents ?? 0) / 100).toFixed(2)} required.`,
    }

  const raw =
    c.discount_type === 'percent'
      ? Math.round((subtotalCents * c.value) / 100)
      : c.value // fixed coupons store the amount in cents
  const discountCents = Math.max(0, Math.min(raw, subtotalCents))
  return { valid: true, discountCents, code: c.code }
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response(null, { headers: CORS })

  try {
    const supabase = createClient(
      Deno.env.get('SUPABASE_URL')!,
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
    )

    const body = await req.json()

    // Where a checkout the browser started has got to. A bank-transfer buyer
    // ends on Stripe's instructions page, not on /checkout/success, so the
    // storefront asks this on its next visit to know whether to empty the cart.
    // Returns only the two statuses: nothing about the buyer or the order.
    if (body?.action === 'session-status') {
      const sessionId = typeof body.sessionId === 'string' ? body.sessionId : ''
      if (!/^cs_(live|test)_[A-Za-z0-9]{10,200}$/.test(sessionId)) {
        return json({ error: 'Invalid session id' }, 400)
      }
      try {
        const s = await stripe.checkout.sessions.retrieve(sessionId)
        return json({ status: s.status, paymentStatus: s.payment_status })
      } catch {
        return json({ error: 'Session not found' }, 404)
      }
    }

    // Lightweight endpoint used by the cart to preview a coupon before paying.
    if (body?.action === 'validate-coupon') {
      const result = await evaluateCoupon(
        supabase,
        body.code ?? '',
        Number(body.subtotalCents) || 0,
      )
      return json(result)
    }

    const { items, email, billing, contact, shipping, shippingMethodId, couponCode } = body

    if (!Array.isArray(items) || items.length === 0) {
      return json({ error: 'No items' }, 400)
    }

    // Every order needs both an email and a phone number (same rules as the cart form).
    const contactEmail = typeof contact?.email === 'string' ? contact.email.trim() : ''
    const contactPhone = typeof contact?.phone === 'string' ? contact.phone.trim() : ''
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(contactEmail)) {
      return json({ error: 'A valid email address is required' }, 400)
    }
    if (
      !/^\+?[\d\s().-]+$/.test(contactPhone) ||
      !/^\d{7,15}$/.test(contactPhone.replace(/\D/g, ''))
    ) {
      return json({ error: 'A valid phone number is required' }, 400)
    }

    // Decide the price tier from the AUTHENTICATED caller, never the body userId
    // (wholesale prices are lower, so a spoofed id must not underprice the cart).
    // Only an approved business account gets wholesale prices.
    let approvedBusiness = false
    // The verified caller id. The webhook links the order to this user and may
    // save the checkout phone on their profile, so it must not come from the body.
    let authUserId: string | null = null
    const authHeader = req.headers.get('Authorization') ?? ''
    const token = authHeader.replace(/^Bearer\s+/i, '')
    if (token) {
      const { data: userData } = await supabase.auth.getUser(token)
      if (userData?.user) {
        authUserId = userData.user.id
        const { data: prof } = await supabase
          .from('profiles')
          .select('account_type, business_status')
          .eq('id', userData.user.id)
          .maybeSingle()
        approvedBusiness =
          prof?.account_type === 'business' && prof?.business_status === 'approved'
      }
    }

    // Fetch prices + availability from DB — never trust client-supplied prices.
    const requestedIds: string[] = items.map((i: { productId: string }) => i.productId)
    const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
    const uuidIds = requestedIds.filter((id) => uuidPattern.test(id))
    // Older Home showcase carts used `home-<slug>` as a temporary identifier.
    // Resolve those entries by slug so an existing cart remains checkout-safe.
    const legacySlugs = requestedIds
      .filter((id) => id.startsWith('home-'))
      .map((id) => id.slice(5))
      .filter((slug) => /^[a-z0-9-]+$/.test(slug))
    const productColumns =
      'id, slug, name, price_cents, business_price_cents, currency, is_active, is_coming_soon, stock, track_inventory, weight_grams, categories(vat_percentage)'
    const [uuidProducts, slugProducts] = await Promise.all([
      uuidIds.length
        ? supabase.from('products').select(productColumns).in('id', uuidIds)
        : Promise.resolve({ data: [], error: null }),
      legacySlugs.length
        ? supabase.from('products').select(productColumns).in('slug', legacySlugs)
        : Promise.resolve({ data: [], error: null }),
    ])
    if (uuidProducts.error) throw uuidProducts.error
    if (slugProducts.error) throw slugProducts.error

    const products = [...(uuidProducts.data ?? []), ...(slugProducts.data ?? [])]
    const byId = new Map<string, (typeof products)[number]>()
    for (const product of products) {
      byId.set(product.id, product)
      byId.set(`home-${product.slug}`, product)
    }
    // Validated cart lines. The Stripe line items are built once delivery is
    // known, because delivery VAT depends on the mix of rates in the cart.
    const cartLines: Array<{ id: string; name: string; qty: number; unitPrice: number; vatPercent: number }> = []
    let subtotalCents = 0
    let netGrams = 0
    let currency = 'eur'

    for (const item of items) {
      const p = byId.get(item.productId) as
        | { id: string; name: string; price_cents: number; business_price_cents: number | null; currency: string; is_active: boolean; is_coming_soon: boolean; stock: number | null; track_inventory: boolean; weight_grams: number | null; categories: unknown }
        | undefined
      // Only sell products that are active and not still "coming soon".
      if (!p || !p.is_active || p.is_coming_soon) {
        return json({ error: `Product unavailable: ${item.productId}` }, 400)
      }
      const qty = Number(item.quantity)
      if (!Number.isInteger(qty) || qty < 1) {
        return json({ error: `Invalid quantity for ${p.name}` }, 400)
      }
      // Block overselling when the product tracks inventory.
      if (p.track_inventory && p.stock != null && p.stock < qty) {
        return json({ error: `Not enough stock for ${p.name}` }, 400)
      }
      // Approved business accounts pay wholesale; everyone else pays retail.
      const unitPrice =
        approvedBusiness && p.business_price_cents != null
          ? p.business_price_cents
          : p.price_cents
      currency = p.currency ?? 'eur'
      subtotalCents += unitPrice * qty
      netGrams += (p.weight_grams ?? 0) * qty
      cartLines.push({
        id: p.id,
        name: p.name,
        qty,
        unitPrice,
        vatPercent: productVatPercent(p.categories),
      })
    }

    // Delivery — recomputed server-side from the admin rates so it always
    // matches what the cart shows (and can't be tampered with by the client).
    const shippingResult = await resolveShipping(
      supabase,
      shipping?.country ?? '',
      shippingMethodId,
      netGrams,
      netGrams + PACKAGING_TARE_GRAMS,
    )
    if ('error' in shippingResult) {
      return json({ error: shippingResult.error }, 400)
    }

    // Where the parcel goes. AKIS office-to-office needs the chosen office and no
    // street address; AKIS home delivery and every UPS destination need a full
    // address. Only the fields for the chosen kind are kept on the order.
    const pickupOffice = text(shipping?.pickupOffice, 300)
    const address = {
      country: text(shipping?.country),
      state: text(shipping?.state),
      city: text(shipping?.city),
      street: text(shipping?.street),
      building: text(shipping?.building),
      floor: text(shipping?.floor),
      apartment: text(shipping?.apartment),
      postalCode: text(shipping?.postalCode),
    }
    const hasAddress = address.city !== '' && address.street !== '' && address.postalCode !== ''
    let destination: Record<string, string>
    if (shippingResult.officePickup) {
      if (pickupOffice) {
        destination = { country: address.country, city: address.city, pickupOffice }
      } else if (hasAddress) {
        // A cart loaded before office selection existed sends an address instead.
        // Keep it so the order is not lost. The owner can confirm the office by phone.
        destination = address
      } else {
        return json({ error: 'Please choose the AKIS Express office to collect from.' }, 400)
      }
    } else {
      if (!hasAddress) {
        return json({ error: 'A full delivery address is required.' }, 400)
      }
      destination = address
    }

    const shippingCents = shippingResult.cents
    const goodsVat: VatLine[] = cartLines.map((l) => ({
      amountCents: l.unitPrice * l.qty,
      vatPercent: l.vatPercent,
    }))
    // Delivery follows the VAT rate of the goods. A cart mixing 5% and 19%
    // goods gets one delivery line per rate, split by the goods' value.
    const shippingParts = splitShippingByVat(goodsVat, shippingCents)

    // Every line (goods and delivery alike) carries its inclusive VAT rate so
    // Stripe breaks the tax out per rate on the invoice instead of hiding it in
    // the total. The account tax id puts our own VAT number on the invoice; all
    // are registered once in Stripe, so fetch them together.
    const percents = [...new Set([...goodsVat, ...shippingParts].map((l) => l.vatPercent))]
    const [taxRateIds, accountTaxId] = await Promise.all([
      Promise.all(percents.map(async (pct) => [pct, await getVatTaxRateId(pct)] as const)).then(
        (entries) => new Map(entries),
      ),
      getAccountTaxId(),
    ])
    const taxRatesFor = (pct: number) => {
      const id = taxRateIds.get(pct)
      return id ? { tax_rates: [id] } : {}
    }

    const lineItems: Stripe.Checkout.SessionCreateParams.LineItem[] = cartLines.map((l) => ({
      price_data: {
        currency,
        unit_amount: l.unitPrice,
        // The webhook rebuilds the order lines from these line items:
        // product_id says which product, unit_amount the price charged
        // (wholesale or retail). There is no cart list in the session metadata.
        product_data: { name: l.name, metadata: { product_id: l.id } },
      },
      quantity: l.qty,
      ...taxRatesFor(l.vatPercent),
    }))
    for (const part of shippingParts) {
      lineItems.push({
        price_data: {
          currency,
          unit_amount: part.amountCents,
          product_data: {
            name:
              shippingParts.length > 1
                ? `Delivery — ${shippingResult.name} (${part.vatPercent}% VAT share)`
                : `Delivery — ${shippingResult.name}`,
          },
        },
        quantity: 1,
        ...taxRatesFor(part.vatPercent),
      })
    }

    // Coupon — re-validated here (client value is never trusted).
    let discountCents = 0
    let appliedCode: string | undefined
    const discounts: Stripe.Checkout.SessionCreateParams.Discount[] = []
    if (couponCode) {
      const result = await evaluateCoupon(supabase, couponCode, subtotalCents)
      if (result.valid && result.discountCents > 0) {
        discountCents = result.discountCents
        appliedCode = result.code
        // A one-off Stripe coupon for the exact computed amount keeps the
        // charged total equal to the breakdown regardless of percent/fixed.
        const stripeCoupon = await stripe.coupons.create({
          amount_off: discountCents,
          currency,
          duration: 'once',
          name: appliedCode,
        })
        discounts.push({ coupon: stripeCoupon.id })
      }
    }

    const totalCents = Math.max(0, subtotalCents - discountCents) + shippingCents
    // VAT is included in the prices; this is the portion contained in the total,
    // per rate (goods and their share of delivery), after the coupon.
    const vatCents = includedVatCents([...goodsVat, ...shippingParts], discountCents)

    // Send the buyer back to the storefront that started checkout: local dev
    // returns to localhost, production returns to the live site. Unknown origins
    // fall back to CLIENT_URL so this can't be abused as an open redirect.
    //
    // CLIENT_URL is the canonical domain (no `www`). The `www` host is accepted
    // too, so a buyer who somehow started checkout there is not bounced across
    // domains after paying. Everything else falls back to the canonical origin.
    const fallbackUrl = Deno.env.get('CLIENT_URL') ?? 'https://discusmileniumcy.com'
    const origin = req.headers.get('origin') ?? ''
    const isLocalhost = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)
    const isCanonical = origin === fallbackUrl || origin === fallbackUrl.replace('://', '://www.')
    const clientUrl = isLocalhost || isCanonical ? origin : fallbackUrl
    // Stripe limits metadata to 50 keys of at most 500 characters each. Nothing
    // here grows with the cart, and the longest groups are split per field:
    // 2-4 fixed keys + 12 billing + 3 contact + 9 ship = at most 28 keys.
    const metadata: Record<string, string> = {
      amounts: JSON.stringify({
        subtotal: subtotalCents,
        shipping: shippingCents,
        discount: discountCents,
        vat: vatCents,
        total: totalCents,
      }),
      shipMethodId: shippingResult.methodId,
    }
    if (authUserId) metadata.userId = authUserId
    if (appliedCode) metadata.coupon = appliedCode
    putFields(metadata, 'billing', billing, BILLING_FIELDS)
    putFields(metadata, 'contact', contact, CONTACT_FIELDS)
    putFields(metadata, 'ship', destination, Object.keys(destination))

    const customerEmail: string | undefined =
      email || contact?.email || billing?.email || undefined
    // Attaching a customer with preferred_locales = ["en"] is what forces the
    // invoice PDF and Stripe's emails into English.
    const customerId = customerEmail
      ? await resolveCustomerId(customerEmail, contactPhone)
      : null
    const invoiceMessage = [
      'Hello,',
      'Thank you for your purchase from Discusfood.',
      '',
      'Attached to this email you will find your payment invoice.',
      'If you have any questions about your order, you can contact us.',
      '',
      'Regards,',
      'discusmilenium@outlook.com',
    ].join('\n')

    const params: Stripe.Checkout.SessionCreateParams = {
      mode: 'payment',
      line_items: lineItems,
      ...(discounts.length ? { discounts } : {}),
      payment_intent_data: {
        description: 'Your order has been received and is being processed. Thank you for your order.',
      },
      success_url: `${clientUrl}/checkout/success?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${clientUrl}/cart`,
      // Pin Checkout to English too, so Stripe cannot fall back to the browser
      // locale for the customer record it touches during the session.
      locale: INVOICE_LOCALE,
      ...(customerId
        ? {
            customer: customerId,
            // Without this the invoice would bill to the customer's stored
            // address rather than the one collected at Checkout.
            customer_update: { address: 'auto', name: 'auto' },
          }
        : customerEmail
          ? { customer_email: customerEmail }
          : {}),
      billing_address_collection: 'required',
      // Generate a paid Stripe Invoice for every successful one-time Checkout
      // payment. When "Successful payments" is enabled in Stripe's customer
      // email settings, Stripe emails the customer an invoice summary with the
      // downloadable invoice PDF. Business details are added when available.
      invoice_creation: {
        enabled: true,
        invoice_data: {
          description: invoiceMessage,
          // Prints "CY VAT CY60329173O" under the company address.
          ...(accountTaxId ? { account_tax_ids: [accountTaxId] } : {}),
          ...(billing
            ? {
                custom_fields: [
                  { name: 'Company', value: billing.company.slice(0, 30) },
                  { name: 'VAT / Tax ID', value: billing.vatNumber.slice(0, 30) },
                ],
                ...(billing.registrationNumber
                  ? { footer: `Company registration: ${billing.registrationNumber}` }
                  : {}),
              }
            : {}),
        },
      },
      metadata,
      // EU bank transfer. Stripe offers it next to card once "Bank transfers"
      // is on in Dashboard > Settings > Payment methods, and only when the
      // session has a customer. The customer gets their own virtual IBAN and a
      // reference, and the webhook saves the order as awaiting_payment until
      // the money arrives.
      ...(customerId
        ? {
            payment_method_options: {
              customer_balance: {
                funding_type: 'bank_transfer',
                bank_transfer: {
                  type: 'eu_bank_transfer',
                  eu_bank_transfer: { country: BANK_TRANSFER_COUNTRY },
                },
              },
            },
          }
        : {}),
    }

    let session: Stripe.Checkout.Session
    try {
      session = await stripe.checkout.sessions.create(params)
    } catch (err) {
      // Card payments must never depend on the bank-transfer setup. If Stripe
      // rejects those options (for example bank transfers are off in the
      // Dashboard), open the session again without them.
      const e = err as { type?: string; param?: string; message?: string }
      const aboutBankTransfer = /customer_balance|bank_transfer/.test(`${e.param ?? ''} ${e.message ?? ''}`)
      if (!params.payment_method_options || e.type !== 'StripeInvalidRequestError' || !aboutBankTransfer) {
        throw err
      }
      console.error('[checkout] bank transfer options rejected, opening card-only session:', e.message)
      delete params.payment_method_options
      session = await stripe.checkout.sessions.create(params)
    }

    return json({ id: session.id, url: session.url })
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Internal error'
    console.error('[checkout]', err)
    return json({ error: message }, 500)
  }
})

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...CORS, 'Content-Type': 'application/json' },
  })
}
