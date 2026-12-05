import type { Product } from '../types'
import { supabase } from './supabase'

const CHECKOUT_URL = `${import.meta.env.VITE_SUPABASE_URL}/functions/v1/checkout`
// Keep the shared upcoming-product artwork with the storefront build so every
// card can display it even when remote product storage is unavailable.
const COMING_SOON_IMAGE =
  '/pictures/New%20products%20Coming%20Soon/yearbook-2026-cover.png'

/** Storefront image for a product: the shared "coming soon" placeholder while
 *  it's still upcoming, otherwise the image stored on the product itself. */
function productImageUrl(isComingSoon: boolean, imageUrl?: string | null) {
  return isComingSoon ? COMING_SOON_IMAGE : imageUrl
}

/**
 * Fetch the active product catalog from Supabase (public, RLS-protected).
 *
 * `price_cents` is the RETAIL price everyone sees by default. When
 * `businessApproved` is true, the effective wholesale price for each product is
 * fetched through the `business_prices()` RPC (which only returns rows for an
 * approved business caller) and overlaid, so every downstream consumer
 * (cards, detail, cart) shows the business price. Anonymous / personal callers
 * never receive wholesale prices.
 */
export async function fetchProducts(businessApproved = false): Promise<Product[]> {
  const { data, error } = await supabase
    .from('products')
    .select(
      'id, slug, name, description, details, price_cents, currency, image_url, weight_grams, stock, is_active, is_coming_soon, created_at, categories(name, slug, vat_percentage)',
    )
    .eq('is_active', true)
    .order('created_at', { ascending: false })

  if (error) throw error

  // Map Postgres snake_case columns to the front-end Product shape.
  const products = (data ?? []).map((p) => {
    const category = (Array.isArray(p.categories) ? p.categories[0] : p.categories) as
      | { name: string; slug: string; vat_percentage: number | string | null }
      | null
      | undefined
    return {
      id: p.id,
      slug: p.slug,
      name: p.name,
      description: p.description,
      details: p.details,
      priceCents: p.price_cents,
      currency: p.currency,
      imageUrl: productImageUrl(p.is_coming_soon, p.image_url),
      weightGrams: p.weight_grams,
      stock: p.stock,
      isActive: p.is_active,
      isComingSoon: p.is_coming_soon,
      categoryName: category?.name ?? null,
      categorySlug: category?.slug ?? null,
      vatPercent: category?.vat_percentage != null ? Number(category.vat_percentage) : null,
    }
  })

  if (businessApproved) {
    const { data: overrides } = await supabase.rpc('business_prices')
    if (Array.isArray(overrides) && overrides.length > 0) {
      const byId = new Map(
        (overrides as { id: string; price_cents: number }[]).map((r) => [r.id, r.price_cents]),
      )
      for (const product of products) {
        const wholesale = byId.get(product.id)
        if (wholesale != null) product.priceCents = wholesale
      }
    }
  }

  return products
}

export interface CheckoutItem {
  productId: string
  quantity: number
}

export interface CheckoutBilling {
  company: string
  vatNumber: string
  registrationNumber?: string
  contactName?: string
  phone?: string
  email?: string
  address1?: string
  address2?: string
  city?: string
  state?: string
  postalCode?: string
  country?: string
}

/** Who the order is for and how to reach them. */
export interface CheckoutContact {
  fullName: string
  email?: string
  phone?: string
}

/** Detailed delivery address collected before payment. */
/**
 * Where the parcel goes: a street address, or — for an AKIS office-pickup method —
 * the chosen AKIS Express office (then `city` is the office's city and there is
 * no street / post code).
 */
export interface CheckoutShipping {
  country: string
  state?: string
  city: string
  street?: string
  building?: string
  floor?: string
  apartment?: string
  postalCode?: string
  /** AKIS office label (name — address, city) for office-pickup orders. */
  pickupOffice?: string
}

export interface CheckoutCustomer {
  userId?: string
  email?: string
  billing?: CheckoutBilling
  contact?: CheckoutContact
  shipping?: CheckoutShipping
  /** Admin shipping_methods.id the customer picked; server re-validates it. */
  shippingMethodId?: string
  couponCode?: string
}

/** Create a Stripe Checkout session and return its redirect URL. */
export async function createCheckout(
  items: CheckoutItem[],
  customer?: CheckoutCustomer,
): Promise<{ id: string; url: string }> {
  // Pass the signed-in user's token so the server can price the cart for the
  // authenticated account (approved business = wholesale). Anonymous carts send
  // no token and are priced at retail.
  const { data } = await supabase.auth.getSession()
  const accessToken = data.session?.access_token
  const res = await fetch(CHECKOUT_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(accessToken ? { Authorization: `Bearer ${accessToken}` } : {}),
    },
    body: JSON.stringify({ items, ...customer }),
  })
  if (!res.ok) throw new Error(`Checkout failed (${res.status})`)
  return res.json()
}

/**
 * Where a Stripe Checkout session stands: `status` is open | complete | expired.
 * A session is complete once the buyer finished Checkout, including a bank
 * transfer that has not arrived yet. Returns null when it cannot be checked.
 */
export async function fetchCheckoutStatus(
  sessionId: string,
): Promise<{ status: 'open' | 'complete' | 'expired'; paymentStatus: string } | null> {
  try {
    const res = await fetch(CHECKOUT_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'session-status', sessionId }),
    })
    return res.ok ? await res.json() : null
  } catch {
    return null
  }
}

export interface CouponResult {
  valid: boolean
  /** Discount in cents for the given subtotal (0 when invalid). */
  discountCents: number
  /** Normalised coupon code echoed back when valid. */
  code?: string
  /** Human-readable reason shown when the coupon can't be applied. */
  message?: string
}

export interface PublicReview {
  id: string
  authorName: string
  rating: number
  comment: string
  createdAt: string
}

const CONTACT_REVIEW_PREFIX = '[[contact-review]]'

/** Load only admin-approved general reviews for the Contact page. */
export async function fetchApprovedContactReviews(): Promise<PublicReview[]> {
  const { data, error } = await supabase
    .from('reviews')
    .select('id, author_name, rating, comment, created_at')
    .eq('status', 'approved')
    .like('comment', `${CONTACT_REVIEW_PREFIX}%`)
    .order('created_at', { ascending: false })

  if (error) throw error

  return (data ?? []).map((review) => ({
    id: review.id,
    authorName: review.author_name ?? 'Anonymous',
    rating: review.rating,
    comment: review.comment.slice(CONTACT_REVIEW_PREFIX.length),
    createdAt: review.created_at,
  }))
}

export interface MyContactReview extends PublicReview {
  /** Moderation state — only the author and admins can see non-approved rows. */
  status: 'pending' | 'approved' | 'rejected'
}

/**
 * Load the signed-in user's OWN Contact-page reviews, any status. RLS
 * (reviews_owner_read) restricts this to the caller's own rows, so a pending
 * review is visible to its author here while staying hidden from the public.
 */
export async function fetchMyContactReviews(userId: string): Promise<MyContactReview[]> {
  const { data, error } = await supabase
    .from('reviews')
    .select('id, author_name, rating, comment, status, created_at')
    .eq('user_id', userId)
    .like('comment', `${CONTACT_REVIEW_PREFIX}%`)
    .order('created_at', { ascending: false })

  if (error) throw error

  return (data ?? []).map((review) => ({
    id: review.id,
    authorName: review.author_name ?? 'Anonymous',
    rating: review.rating,
    comment: review.comment.slice(CONTACT_REVIEW_PREFIX.length),
    status: review.status,
    createdAt: review.created_at,
  }))
}

/** Submit a general review to the admin moderation queue. */
export async function submitContactReview(input: {
  userId: string
  authorName: string
  rating: number
  comment: string
}): Promise<void> {
  // The existing production schema requires every review to reference a
  // product. Contact-page reviews use the first active product internally and
  // carry a private prefix so they can still be separated from product reviews.
  const { data: product, error: productError } = await supabase
    .from('products')
    .select('id')
    .eq('is_active', true)
    .order('created_at', { ascending: true })
    .limit(1)
    .maybeSingle()

  if (productError) throw productError
  if (!product) throw new Error('No active product is available for this review.')

  const { error } = await supabase.from('reviews').insert({
    product_id: product.id,
    user_id: input.userId,
    author_name: input.authorName.trim(),
    rating: input.rating,
    comment: `${CONTACT_REVIEW_PREFIX}${input.comment.trim()}`,
    status: 'pending',
  })

  if (error) throw error
}

/**
 * Validate a coupon against the live `coupons` table and return the discount it
 * would apply to the given subtotal. Runs server-side (service role) so it works
 * regardless of table RLS and never exposes the full coupon list to the browser.
 */
export async function validateCoupon(
  code: string,
  subtotalCents: number,
): Promise<CouponResult> {
  const res = await fetch(CHECKOUT_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'validate-coupon', code, subtotalCents }),
  })
  if (!res.ok) return { valid: false, discountCents: 0, message: 'Could not check coupon.' }
  return res.json()
}
