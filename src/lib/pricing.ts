// Single source of truth for cart pricing. The Stripe checkout Edge Function
// mirrors these exact rules server-side so the amount charged always matches
// the breakdown shown here (never trust the client for money).
//
// Delivery is NOT hard-coded here: it comes from the admin-managed shipping
// zones/methods (see src/lib/shipping.ts) and is passed in as `shippingCents`.
//
// VAT: catalog prices are VAT-inclusive, so VAT is the portion already inside
// the total, never added on top. The rate comes from the product's category
// (categories.vat_percentage): 5% for fish food, 19% for water conditioners
// and equipment. Delivery takes the rate of the goods it carries, split by
// their value when the cart mixes rates.

/** Cyprus standard rate: used when a product's category rate is unknown. */
export const STANDARD_VAT_PERCENT = 19

/** An amount (VAT-inclusive, in cents) and the VAT rate inside it. */
export interface VatLine {
  amountCents: number
  vatPercent: number
}

export interface PriceBreakdown {
  /** Sum of line items (VAT-inclusive). */
  subtotalCents: number
  /** Coupon discount applied to the goods (already validated server-side). */
  discountCents: number
  /** Delivery charge (0 when free shipping is unlocked). */
  shippingCents: number
  /** VAT portion contained within the total (informational, not additive). */
  vatCents: number
  /** The distinct VAT rates in the cart, lowest first (for the "Includes VAT" label). */
  vatPercents: number[]
  /** What the customer actually pays. */
  totalCents: number
}

/**
 * Split the delivery charge between the VAT rates of the goods, in proportion
 * to the goods' value at each rate. One rate in the cart gives one part. The
 * last part takes the rounding remainder, so the parts always add up exactly.
 * Mirrored in the checkout function, where each part becomes a delivery line.
 */
export function splitShippingByVat(goods: VatLine[], shippingCents: number): VatLine[] {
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
 * VAT contained in VAT-inclusive lines after a discount, which is spread over
 * the lines by value (the way Stripe spreads an amount-off coupon). Rounded
 * per line, as Stripe rounds each line's tax, so the cart matches the invoice
 * to the cent.
 */
export function includedVatCents(lines: VatLine[], discountCents: number): number {
  const gross = lines.reduce((sum, l) => sum + l.amountCents, 0)
  if (gross <= 0) return 0
  const kept = Math.max(0, gross - discountCents) / gross
  return lines.reduce((sum, l) => {
    const net = Math.round(l.amountCents * kept)
    return sum + Math.round((net * l.vatPercent) / (100 + l.vatPercent))
  }, 0)
}

/**
 * Build the full price breakdown. `goods` are the cart lines (price × quantity
 * with each product's VAT rate); `discountCents` comes from the server-side
 * coupon validation; `shippingCents` is the resolved delivery cost for the
 * customer's chosen country + method. Pass 0 for either when not applicable.
 */
export function computeBreakdown(
  goods: VatLine[],
  discountCents = 0,
  shippingCents = 0,
): PriceBreakdown {
  const subtotalCents = goods.reduce((sum, l) => sum + l.amountCents, 0)
  const safeDiscount = Math.max(0, Math.min(discountCents, subtotalCents))
  const safeShipping = Math.max(0, shippingCents)
  const totalCents = Math.max(0, subtotalCents - safeDiscount + safeShipping)
  const vatCents = includedVatCents(
    [...goods, ...splitShippingByVat(goods, safeShipping)],
    safeDiscount,
  )
  const vatPercents = [...new Set(goods.map((l) => l.vatPercent))].sort((a, b) => a - b)
  return {
    subtotalCents,
    discountCents: safeDiscount,
    shippingCents: safeShipping,
    vatCents,
    vatPercents,
    totalCents,
  }
}
