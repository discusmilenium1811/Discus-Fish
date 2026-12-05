import Stripe from 'npm:stripe@17'
import { adminDb, mirrorInvoice, mirrorSessionInvoice, stripe } from '../_shared/invoices.ts'

Deno.serve(async (req) => {
  const signature = req.headers.get('stripe-signature')
  if (!signature) return new Response('Missing stripe-signature', { status: 400 })

  const rawBody = await req.arrayBuffer()

  let event: Stripe.Event
  try {
    event = await stripe.webhooks.constructEventAsync(
      new Uint8Array(rawBody),
      signature,
      Deno.env.get('STRIPE_WEBHOOK_SECRET')!,
    )
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Invalid signature'
    console.error('[stripe-webhook] signature error:', message)
    return new Response(`Webhook Error: ${message}`, { status: 400 })
  }

  try {
    if (event.type === 'checkout.session.completed') {
      const session = event.data.object as Stripe.Checkout.Session
      try {
        await recordOrder(session)
      } finally {
        // Runs even when the order insert failed or was a duplicate: the owner's
        // invoice copy must not depend on it. Never throws (see mirrorInvoice).
        await mirrorSessionInvoice(session)
      }
    } else if (event.type === 'invoice.paid' || event.type === 'invoice.finalized') {
      // Safety net: fills in the PDF/number if the invoice was not yet finalized
      // when the checkout session completed. Enable these events on the endpoint
      // to get it; the flow works on checkout.session.completed alone.
      await mirrorInvoice(event.data.object as Stripe.Invoice, null)
    }
  } catch (err) {
    console.error(`[stripe-webhook] ${event.type} error:`, err)
    // A non-2xx answer makes Stripe redeliver the event, so a transient failure
    // (Stripe or the database unreachable) recovers instead of losing the order.
    // Redelivery is safe: an order already saved is caught by its unique
    // session id, and the invoice mirror is idempotent.
    return new Response('Webhook handler failed', { status: 500 })
  }

  return new Response(JSON.stringify({ received: true }), {
    headers: { 'Content-Type': 'application/json' },
  })
})

/**
 * The products, quantities and unit prices actually charged in the checkout
 * session, read from its line items (Checkout allows up to 100, so one page is
 * all of them). Keyed by the product_id the checkout function puts on each
 * product; the delivery line has none and is skipped. byName prices the lines
 * of sessions created before product_id was added. Throws when Stripe cannot be
 * reached, so the event is redelivered rather than saved without its lines.
 */
async function chargedLines(sessionId: string) {
  const byId = new Map<string, { quantity: number; unitCents: number }>()
  const byName = new Map<string, number>()
  const items = await stripe.checkout.sessions.listLineItems(sessionId, {
    limit: 100,
    expand: ['data.price.product'],
  })
  for (const li of items.data) {
    const unitCents = li.price?.unit_amount
    if (unitCents == null) continue
    if (li.description) byName.set(li.description, unitCents)
    const product = li.price?.product
    const productId =
      product && typeof product === 'object' && !product.deleted
        ? product.metadata?.product_id
        : undefined
    if (!productId) continue
    const quantity = (byId.get(productId)?.quantity ?? 0) + (li.quantity ?? 0)
    byId.set(productId, { quantity, unitCents })
  }
  return { byId, byName }
}

/**
 * A group of metadata fields that the checkout function writes as separate
 * `<prefix>_<field>` keys (Stripe caps each value at 500 characters). Sessions
 * created before that change carry the group as one JSON value under `prefix`.
 */
function readFields(
  metadata: Stripe.Metadata | null,
  prefix: string,
): Record<string, string> | null {
  if (!metadata) return null
  const fields: Record<string, string> = {}
  for (const [key, value] of Object.entries(metadata)) {
    if (key.startsWith(`${prefix}_`)) fields[key.slice(prefix.length + 1)] = value
  }
  if (Object.keys(fields).length) return fields
  try { return metadata[prefix] ? JSON.parse(metadata[prefix]) : null } catch { return null }
}

async function recordOrder(session: Stripe.Checkout.Session) {
  const supabase = adminDb()

  // The cart comes from what Stripe charged, not from metadata, so it has no
  // size limit. Only sessions created before line items carried product_id
  // still need the old metadata list.
  const charged = await chargedLines(session.id)
  let cart = [...charged.byId].map(([id, line]) => ({ id, q: line.quantity }))
  if (!cart.length) {
    try { cart = JSON.parse(session.metadata?.cart ?? '[]') } catch { /* ignore */ }
  }

  const billing = readFields(session.metadata, 'billing')
  const contact = readFields(session.metadata, 'contact')
  const ship = readFields(session.metadata, 'ship')

  let amounts: Record<string, number> | null = null
  try { amounts = session.metadata?.amounts ? JSON.parse(session.metadata.amounts) : null } catch { /* ignore */ }

  const couponCode = session.metadata?.coupon ?? null
  const userId = session.metadata?.userId ?? null

  // Flatten the detailed delivery form into the order's two address lines. An
  // AKIS office-pickup order has no street address: the chosen office goes on
  // the first line so the owner knows where to send the parcel.
  const join = (...parts: (string | undefined | null)[]) =>
    parts.filter((p) => p && p.trim()).join(', ') || null
  const shipAddress1 = ship?.pickupOffice
    ? `AKIS office pickup: ${ship.pickupOffice}`
    : ship
      ? join(ship.street, ship.building && `Bldg ${ship.building}`)
      : null
  const shipAddress2 = ship && !ship.pickupOffice
    ? join(
        ship.floor && `Floor ${ship.floor}`,
        ship.apartment && `Apt ${ship.apartment}`,
        ship.state,
      )
    : null

  // Fetch product snapshots (name + price at time of purchase)
  const ids = cart.map((c) => c.id)
  const { data: products } = ids.length
    ? await supabase
        .from('products')
        .select('id, name, price_cents, stock, track_inventory')
        .in('id', ids)
    : { data: [] }

  const byId = new Map((products ?? []).map((p) => [p.id, p]))

  const { data: order, error } = await supabase
    .from('orders')
    .insert({
      stripe_session_id: session.id,
      stripe_payment_intent_id:
        typeof session.payment_intent === 'string'
          ? session.payment_intent
          : (session.payment_intent as Stripe.PaymentIntent | null)?.id ?? null,
      email: session.customer_details?.email ?? null,
      amount_total_cents: session.amount_total ?? 0,
      currency: session.currency ?? 'eur',
      status: 'paid',
      user_id: userId,
      // Order totals (server-computed in the checkout function).
      subtotal_cents: amounts?.subtotal ?? null,
      shipping_cents: amounts?.shipping ?? null,
      discount_cents: amounts?.discount ?? null,
      tax_cents: amounts?.vat ?? null,
      shipping_method_id: session.metadata?.shipMethodId ?? null,
      // Delivery address from the pre-checkout form.
      ship_name: contact?.fullName || null,
      ship_address1: shipAddress1,
      ship_address2: shipAddress2,
      ship_city: ship?.city || null,
      ship_postal_code: ship?.postalCode || null,
      ship_country: ship?.country || null,
      // Contact / billing snapshot (business billing takes precedence).
      billing_company: billing?.company ?? null,
      billing_vat_number: billing?.vatNumber ?? null,
      billing_registration_number: billing?.registrationNumber || null,
      billing_contact_name: billing?.contactName || contact?.fullName || null,
      billing_phone: billing?.phone || contact?.phone || null,
      billing_email: billing?.email || contact?.email || null,
      billing_address1: billing?.address1 || null,
      billing_address2: billing?.address2 || null,
      billing_city: billing?.city || null,
      billing_state: billing?.state || null,
      billing_postal_code: billing?.postalCode || null,
      billing_country: billing?.country || null,
    })
    .select('id')
    .single()

  if (error) {
    // Stripe retries webhook events. A unique violation means this checkout was
    // already saved by an earlier delivery, so there is nothing more to do.
    if (error.code === '23505') return
    throw error
  }

  const lineRows = cart
    .map((c) => {
      const p = byId.get(c.id) as { id: string; name: string; price_cents: number } | undefined
      if (!p) return null
      return {
        order_id: order.id,
        product_id: p.id,
        name: p.name,
        // The price Stripe charged (wholesale for approved business accounts).
        // Retail is only a fallback for an old session whose line has no match.
        unit_price_cents:
          charged.byId.get(p.id)?.unitCents ?? charged.byName.get(p.name) ?? p.price_cents,
        quantity: c.q,
      }
    })
    .filter(Boolean)

  if (lineRows.length) {
    await supabase.from('order_items').insert(lineRows)
  }

  // Remember the checkout phone on a profile that has none yet, so the cart
  // form is pre-filled next time. userId is the checkout function's verified
  // caller. Best-effort: never block the order.
  if (userId && contact?.phone) {
    try {
      await supabase
        .from('profiles')
        .update({ phone: contact.phone })
        .eq('id', userId)
        .or('phone.is.null,phone.eq.')
    } catch (err) {
      console.error('[stripe-webhook] profile phone update failed:', userId, err)
    }
  }

  // Decrement inventory for tracked products and log the sale movement. This
  // runs only on a fresh order insert (duplicate webhook retries return early
  // above), so stock is never double-counted. Best-effort: never block the order.
  for (const c of cart) {
    const p = byId.get(c.id) as
      | { id: string; stock: number | null; track_inventory: boolean }
      | undefined
    if (!p || !p.track_inventory || p.stock == null) continue
    const next = Math.max(0, p.stock - c.q)
    try {
      await supabase.from('products').update({ stock: next }).eq('id', p.id)
      await supabase.from('stock_movements').insert({
        product_id: p.id,
        change: -c.q,
        reason: 'sale',
        created_by: null,
      })
    } catch (err) {
      console.error('[stripe-webhook] stock update failed:', p.id, err)
    }
  }

  // Best-effort: count the coupon redemption. Never let this break order recording.
  if (couponCode) {
    try {
      const { data: c } = await supabase
        .from('coupons')
        .select('id, times_redeemed')
        .eq('code', couponCode)
        .maybeSingle()
      if (c) {
        await supabase
          .from('coupons')
          .update({ times_redeemed: ((c as { times_redeemed: number }).times_redeemed ?? 0) + 1 })
          .eq('id', (c as { id: string }).id)
      }
    } catch (err) {
      console.error('[stripe-webhook] coupon redemption update failed:', err)
    }
  }
}

