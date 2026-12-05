import { useEffect, useMemo, useRef, useState } from 'react'
import { rememberPendingCheckout, type CartItem } from '../hooks/useCart'
import { formatPrice, formatWeight } from '../lib/format'
import {
  createCheckout,
  validateCoupon,
  type CheckoutCustomer,
} from '../lib/api'
import { computeBreakdown, STANDARD_VAT_PERCENT } from '../lib/pricing'
import type { Product } from '../types'
import { useAuth } from '../auth/AuthContext'
import { useTranslation } from '../i18n/LanguageContext'
import {
  AKIS_OFFICES,
  AKIS_PHONE,
  akisOfficeLabel,
  akisOfficesByCity,
} from '../lib/akisOffices'
import {
  billableWeightGrams,
  checkoutCountries,
  fetchPublicShippingRates,
  hasWorldwideZone,
  methodCost,
  methodsForCountry,
  resolveZone,
  WORLDWIDE,
  type ShippingMethod,
  type ShippingRates,
} from '../lib/shipping'

const ITEM_FALLBACK = '/pictures/discus-closeup.webp'

const inputCls =
  'w-full rounded-lg border border-white/15 bg-white/5 px-3 py-2 text-sm text-white placeholder-slate-500 outline-none transition focus:border-cyan-400/60 focus:bg-white/10'

// The native dropdown list renders on a light system background, so the white
// input text would be invisible there. Force a dark option background + light
// text so the country list is readable whether hovered or not.
const optionCls = 'bg-slate-900 text-white'

interface CartDrawerProps {
  open: boolean
  onClose: () => void
  items: CartItem[]
  totalCents: number
  onSetQuantity: (id: string, quantity: number) => void
  onRemove: (id: string) => void
  onClear: () => void
  /** The live catalog: the source of each product's current VAT rate. */
  products: Product[]
}

type Step = 'cart' | 'details'

interface AppliedCoupon {
  code: string
  discountCents: number
}

const EMPTY_FORM = {
  fullName: '',
  email: '',
  phone: '',
  country: '',
  state: '',
  city: '',
  street: '',
  building: '',
  floor: '',
  apartment: '',
  postalCode: '',
  /** AKIS office id, used instead of the address for office-pickup methods. */
  pickupOfficeId: '',
}

const AKIS_OFFICE_GROUPS = akisOfficesByCity()

// Mirrors the server-side check in the checkout edge function.
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
const isValidPhone = (value: string) =>
  /^\+?[\d\s().-]+$/.test(value) && /^\d{7,15}$/.test(value.replace(/\D/g, ''))

export function CartDrawer({
  open,
  onClose,
  items,
  totalCents: subtotalCents,
  onSetQuantity,
  onRemove,
  onClear,
  products,
}: CartDrawerProps) {
  const { t, lang } = useTranslation()
  const { user, profile } = useAuth()
  const [step, setStep] = useState<Step>('cart')
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  // Live admin-managed shipping rates (zones + methods). Drives the country
  // list, the delivery options and the charged amount — all in sync with Admin.
  const [rates, setRates] = useState<ShippingRates | null>(null)
  const [methodId, setMethodId] = useState<string>('')

  useEffect(() => {
    if (!open) return
    let active = true
    const refresh = () => {
      fetchPublicShippingRates()
        .then((next) => {
          if (active) setRates(next)
        })
        .catch(() => {
          /* leave rates null; the UI shows a friendly message and blocks pay */
        })
    }
    refresh()
    const timer = window.setInterval(refresh, 30_000)
    return () => {
      active = false
      window.clearInterval(timer)
    }
  }, [open])

  // Delivery details form.
  const [form, setForm] = useState(EMPTY_FORM)
  const upd =
    (key: keyof typeof form) =>
    (e: React.ChangeEvent<HTMLInputElement>) =>
      setForm((f) => ({ ...f, [key]: e.target.value }))

  // Opens the delivery step, pre-filling contact details from the signed-in
  // account. Only empty fields are filled, so anything already typed is kept.
  function goToDetails() {
    setError(null)
    if (user) {
      const email = user.email ?? ''
      const phone = profile?.phone ?? ''
      setForm((f) => ({
        ...f,
        email: f.email || email,
        phone: f.phone || phone,
      }))
    }
    setStep('details')
  }

  // Coupon.
  const [couponCode, setCouponCode] = useState('')
  const [coupon, setCoupon] = useState<AppliedCoupon | null>(null)
  const [couponMsg, setCouponMsg] = useState<string | null>(null)
  const [couponLoading, setCouponLoading] = useState(false)
  const couponRef = useRef<AppliedCoupon | null>(null)
  useEffect(() => {
    couponRef.current = coupon
  }, [coupon])

  // Re-validate an applied coupon when the cart subtotal changes so the shown
  // discount stays accurate (the server re-checks authoritatively at pay time).
  useEffect(() => {
    const applied = couponRef.current
    if (!applied) return
    let active = true
    validateCoupon(applied.code, subtotalCents)
      .then((res) => {
        if (!active) return
        if (res.valid) {
          setCoupon((prev) =>
            prev ? { ...prev, discountCents: res.discountCents } : prev,
          )
        } else {
          setCoupon(null)
          setCouponMsg(t('cart.couponCleared'))
        }
      })
      .catch(() => {})
    return () => {
      active = false
    }
  }, [subtotalCents, t])

  function handleClose() {
    setStep('cart')
    onClose()
  }

  // Net product weight (drives the Cyprus/AKIS free-under-5 kg threshold) and the
  // billable UPS weight (net + packaging tare, used for the weight-based UPS zones).
  const netGrams = useMemo(
    () =>
      items.reduce(
        (sum, item) => sum + (item.product.weightGrams ?? 0) * Math.max(0, item.quantity),
        0,
      ),
    [items],
  )
  const shipmentGrams = useMemo(
    () =>
      billableWeightGrams(
        items.map((item) => ({
          weightGrams: item.product.weightGrams,
          quantity: item.quantity,
        })),
      ),
    [items],
  )
  // The zone serving the chosen country (drives domestic-vs-weight pricing).
  const zone = useMemo(
    () => (rates ? resolveZone(rates.zones, form.country) : null),
    [rates, form.country],
  )
  // Delivery options for the chosen country, straight from the admin rates.
  const methods = useMemo(
    () => (rates ? methodsForCountry(rates, form.country) : []),
    [rates, form.country],
  )
  /** Delivery price for a method: domestic by net weight, or weight-based for UPS zones. */
  const costFor = (method: ShippingMethod): number =>
    (rates && zone
      ? methodCost(zone, method, rates, netGrams, shipmentGrams)
      : null) ?? 0
  // The picked method (falls back to the cheapest/first available one).
  const selectedMethod =
    methods.find((method) => method.id === methodId) ?? methods[0] ?? null
  const shippingCents = selectedMethod ? costFor(selectedMethod) : 0
  // AKIS office-to-office: the customer picks an office instead of an address.
  // Home delivery and every UPS destination go to the customer's address.
  const isOfficePickup = selectedMethod?.is_office_pickup ?? false
  const pickupOffice = AKIS_OFFICES.find((office) => office.id === form.pickupOfficeId) ?? null

  // Each line's VAT rate comes from the live catalog, because the cart keeps
  // the product as it was when added (a cart saved before category VAT rates
  // existed carries none). The checkout function prices VAT the same way.
  const vatLines = useMemo(() => {
    const liveVat = new Map(products.map((p) => [p.id, p.vatPercent]))
    return items.map((item) => ({
      amountCents: item.product.priceCents * item.quantity,
      vatPercent:
        liveVat.get(item.product.id) ?? item.product.vatPercent ?? STANDARD_VAT_PERCENT,
    }))
  }, [items, products])

  const breakdown = computeBreakdown(
    vatLines,
    coupon?.discountCents ?? 0,
    shippingCents,
  )

  // Country options derived from the admin zones (kept in sync automatically).
  const regionNames = useMemo(() => {
    try {
      return new Intl.DisplayNames(
        [lang === 'el' ? 'el-GR' : lang === 'bg' ? 'bg-BG' : 'en-GB'],
        { type: 'region' },
      )
    } catch {
      return null
    }
  }, [lang])
  const countryOptions = useMemo(() => {
    if (!rates) return []
    return checkoutCountries(rates.zones)
      .map(({ code }) => ({ code, name: regionNames?.of(code) ?? code }))
      .sort((a, b) => a.name.localeCompare(b.name))
  }, [rates, regionNames])
  const showWorldwide = rates ? hasWorldwideZone(rates.zones) : false

  async function applyCoupon() {
    const code = couponCode.trim()
    if (!code) return
    setCouponLoading(true)
    setCouponMsg(null)
    try {
      const res = await validateCoupon(code, subtotalCents)
      if (res.valid) {
        setCoupon({ code: res.code ?? code.toUpperCase(), discountCents: res.discountCents })
        setCouponCode('')
        setCouponMsg(null)
      } else {
        setCoupon(null)
        setCouponMsg(res.message ?? t('cart.couponInvalid'))
      }
    } catch {
      setCoupon(null)
      setCouponMsg(t('cart.couponInvalid'))
    } finally {
      setCouponLoading(false)
    }
  }

  function removeCoupon() {
    setCoupon(null)
    setCouponMsg(null)
  }

  async function handlePay() {
    // Required fields: name, email, phone, country and delivery method, then
    // either the AKIS office (office pickup) or the full address.
    if (!form.fullName.trim() || !form.country.trim()) {
      setError(t('cart.requiredError'))
      return
    }
    if (!selectedMethod) {
      setError(t('cart.shippingRequired'))
      return
    }
    if (isOfficePickup) {
      if (!pickupOffice) {
        setError(t('cart.pickupOfficeRequired'))
        return
      }
    } else if (!form.city.trim() || !form.street.trim() || !form.postalCode.trim()) {
      setError(t('cart.requiredError'))
      return
    }
    if (!form.email.trim() || !form.phone.trim()) {
      setError(t('cart.contactRequired'))
      return
    }
    if (!EMAIL_PATTERN.test(form.email.trim())) {
      setError(t('cart.emailInvalid'))
      return
    }
    if (!isValidPhone(form.phone.trim())) {
      setError(t('cart.phoneInvalid'))
      return
    }

    setLoading(true)
    setError(null)
    try {
      const customer: CheckoutCustomer = {
        contact: {
          fullName: form.fullName.trim(),
          email: form.email.trim(),
          phone: form.phone.trim(),
        },
        shipping:
          isOfficePickup && pickupOffice
            ? {
                country: form.country.trim(),
                city: pickupOffice.city,
                pickupOffice: akisOfficeLabel(pickupOffice),
              }
            : {
                country: form.country.trim(),
                state: form.state.trim() || undefined,
                city: form.city.trim(),
                street: form.street.trim(),
                building: form.building.trim() || undefined,
                floor: form.floor.trim() || undefined,
                apartment: form.apartment.trim() || undefined,
                postalCode: form.postalCode.trim(),
              },
        shippingMethodId: selectedMethod.id,
        couponCode: coupon?.code,
      }

      // Attach the logged-in customer, plus company billing for business accounts.
      if (user) {
        customer.userId = user.id
        customer.email = user.email ?? (form.email.trim() || undefined)
        if (profile?.account_type === 'business' && profile.company_name) {
          customer.billing = {
            company: profile.company_name,
            vatNumber: profile.vat_number ?? '',
            registrationNumber: profile.registration_number ?? undefined,
            contactName: profile.contact_name ?? undefined,
            phone: profile.phone ?? undefined,
            email: profile.billing_email ?? profile.email ?? undefined,
            address1: profile.address_line1 ?? undefined,
            address2: profile.address_line2 ?? undefined,
            city: profile.city ?? undefined,
            state: profile.state ?? undefined,
            postalCode: profile.postal_code ?? undefined,
            country: profile.country ?? undefined,
          }
        }
      } else {
        customer.email = form.email.trim() || undefined
      }

      const { id, url } = await createCheckout(
        items.map((i) => ({ productId: i.product.id, quantity: i.quantity })),
        customer,
      )
      rememberPendingCheckout(id)
      window.location.href = url
    } catch {
      setError(t('cart.error'))
    } finally {
      setLoading(false)
    }
  }

  return (
    <>
      {/* Overlay */}
      <div
        onClick={handleClose}
        className={`fixed inset-0 z-50 bg-slate-950/70 transition-opacity duration-300 ${
          open ? 'opacity-100' : 'pointer-events-none opacity-0'
        }`}
        aria-hidden="true"
      />

      {/* Panel */}
      <aside
        className={`fixed right-0 top-0 z-50 flex h-full w-full max-w-md flex-col bg-slate-900 text-slate-100 shadow-2xl transition-transform duration-300 ${
          open ? 'translate-x-0' : 'translate-x-full'
        }`}
        role="dialog"
        aria-label={t('cart.title')}
      >
        <div className="flex items-center justify-between border-b border-white/10 px-5 py-4">
          <div className="flex items-center gap-2">
            {step === 'details' && (
              <button
                type="button"
                onClick={() => setStep('cart')}
                className="grid h-8 w-8 place-items-center rounded-full text-slate-400 transition hover:bg-white/10 hover:text-white"
                aria-label={t('cart.back')}
              >
                ←
              </button>
            )}
            <h2 className="text-lg font-bold text-white">
              {step === 'details' ? t('cart.deliveryDetails') : t('cart.title')}
            </h2>
          </div>
          <button
            type="button"
            onClick={handleClose}
            className="grid h-8 w-8 place-items-center rounded-full text-slate-400 transition hover:bg-white/10 hover:text-white"
            aria-label={t('cart.close')}
          >
            ✕
          </button>
        </div>

        {items.length === 0 ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-3 px-5 text-center">
            <span className="text-5xl">🛒</span>
            <p className="font-semibold text-slate-200">{t('cart.empty')}</p>
            <p className="text-sm text-slate-400">{t('cart.emptyHint')}</p>
          </div>
        ) : step === 'cart' ? (
          /* ---------------- STEP 1: cart items ---------------- */
          <div className="flex-1 space-y-4 overflow-y-auto px-5 py-4">
            {items.map((item) => (
              <div
                key={item.product.id}
                className="flex gap-3 rounded-xl border border-white/10 bg-white/5 p-3"
              >
                <img
                  src={item.product.imageUrl ?? ITEM_FALLBACK}
                  alt={item.product.name}
                  className="h-16 w-16 shrink-0 rounded-lg object-cover"
                />
                <div className="flex flex-1 flex-col">
                  <div className="flex items-start justify-between gap-2">
                    <p className="text-sm font-semibold text-white">
                      {item.product.name}
                    </p>
                    <button
                      type="button"
                      onClick={() => onRemove(item.product.id)}
                      className="text-xs text-slate-400 hover:text-rose-400"
                      aria-label={`${t('cart.remove')} ${item.product.name}`}
                    >
                      {t('cart.remove')}
                    </button>
                  </div>
                  <p className="text-sm text-slate-400">
                    {formatPrice(item.product.priceCents, item.product.currency)}
                  </p>
                  {item.product.weightGrams != null && item.product.weightGrams > 0 && (
                    <p className="mt-0.5 text-xs text-slate-500">
                      ⚖ {formatWeight(item.product.weightGrams)} {t('cart.each')}
                      {item.quantity > 1 && (
                        <span className="text-slate-400">
                          {' · '}
                          {formatWeight(item.product.weightGrams * item.quantity)}
                        </span>
                      )}
                    </p>
                  )}
                  <div className="mt-2 flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() =>
                        onSetQuantity(item.product.id, item.quantity - 1)
                      }
                      className="grid h-7 w-7 place-items-center rounded-full border border-white/20 text-slate-200 transition hover:bg-white/10"
                      aria-label={t('cart.decrease')}
                    >
                      −
                    </button>
                    <span className="w-6 text-center text-sm font-semibold">
                      {item.quantity}
                    </span>
                    <button
                      type="button"
                      onClick={() =>
                        onSetQuantity(item.product.id, item.quantity + 1)
                      }
                      className="grid h-7 w-7 place-items-center rounded-full border border-white/20 text-slate-200 transition hover:bg-white/10"
                      aria-label={t('cart.increase')}
                    >
                      +
                    </button>
                  </div>
                </div>
              </div>
            ))}

            <button
              type="button"
              onClick={onClear}
              className="text-xs font-medium text-slate-400 hover:text-rose-400"
            >
              {t('cart.clear')}
            </button>
          </div>
        ) : (
          /* ---------------- STEP 2: delivery details ---------------- */
          <div className="flex-1 space-y-5 overflow-y-auto px-5 py-4">
            {/* Contact */}
            <section className="space-y-3">
              <h3 className="text-sm font-bold text-white">{t('cart.contactInfo')}</h3>
              <FieldInput
                label={`${t('cart.fullName')} *`}
                value={form.fullName}
                onChange={upd('fullName')}
                autoComplete="name"
              />
              <div className="grid grid-cols-2 gap-3">
                <FieldInput
                  label={`${t('cart.email')} *`}
                  type="email"
                  value={form.email}
                  onChange={upd('email')}
                  autoComplete="email"
                />
                <FieldInput
                  label={`${t('cart.phone')} *`}
                  type="tel"
                  value={form.phone}
                  onChange={upd('phone')}
                  autoComplete="tel"
                />
              </div>
              <p className="text-xs text-slate-500">{t('cart.contactHint')}</p>
            </section>

            {/* Destination + delivery method — options & prices come from
                Admin > Shipping. Chosen first, because the method decides
                whether we need an address or an AKIS office. */}
            <section className="space-y-3">
              <h3 className="text-sm font-bold text-white">{t('cart.shippingMethod')}</h3>
              <label className="block">
                <span className="mb-1 block text-xs font-medium text-slate-400">
                  {`${t('cart.country')} *`}
                </span>
                <select
                  className={`${inputCls} [color-scheme:dark]`}
                  value={form.country}
                  onChange={(e) =>
                    setForm((f) => ({ ...f, country: e.target.value }))
                  }
                  autoComplete="country-name"
                >
                  <option className={optionCls} value="">{t('cart.selectCountry')}</option>
                  {countryOptions.map((c) => (
                    <option className={optionCls} key={c.code} value={c.code}>
                      {c.name}
                    </option>
                  ))}
                  {showWorldwide && (
                    <option className={optionCls} value={WORLDWIDE}>{t('cart.restOfWorld')}</option>
                  )}
                </select>
              </label>
              {!form.country ? (
                <p className="text-xs text-slate-500">{t('cart.shippingPickCountry')}</p>
              ) : !rates ? (
                <p className="text-xs text-slate-500">{t('cart.shippingLoading')}</p>
              ) : methods.length === 0 ? (
                <p className="text-xs text-rose-300">{t('cart.shippingUnavailable')}</p>
              ) : (
                <div className="space-y-2">
                  {methods.map((method) => {
                    const cost = costFor(method)
                    const checked = selectedMethod?.id === method.id
                    return (
                      <label
                        key={method.id}
                        className={`flex cursor-pointer items-center justify-between gap-3 rounded-lg border px-3 py-2 transition ${
                          checked
                            ? 'border-cyan-400/60 bg-cyan-400/10'
                            : 'border-white/15 bg-white/5 hover:bg-white/10'
                        }`}
                      >
                        <span className="flex items-center gap-2">
                          <input
                            type="radio"
                            name="shipping-method"
                            className="accent-cyan-400"
                            checked={checked}
                            onChange={() => setMethodId(method.id)}
                          />
                          <span>
                            <span className="block text-sm font-semibold text-white">
                              {method.name}
                            </span>
                            {method.estimated_days_min != null && (
                              <span className="block text-xs text-slate-400">
                                {method.estimated_days_min}–
                                {method.estimated_days_max ?? method.estimated_days_min}{' '}
                                {t('cart.days')}
                              </span>
                            )}
                          </span>
                        </span>
                        <span
                          className={`shrink-0 text-sm font-bold ${
                            cost === 0 ? 'text-emerald-400' : 'text-white'
                          }`}
                        >
                          {cost === 0 ? t('cart.shippingFree') : formatPrice(cost, 'eur')}
                        </span>
                      </label>
                    )
                  })}
                </div>
              )}
            </section>

            {isOfficePickup ? (
              /* AKIS office pickup — no street address needed */
              <section className="space-y-3">
                <h3 className="text-sm font-bold text-white">{t('cart.pickupOffice')}</h3>
                <label className="block">
                  <span className="mb-1 block text-xs font-medium text-slate-400">
                    {`${t('cart.pickupOffice')} *`}
                  </span>
                  <select
                    className={`${inputCls} [color-scheme:dark]`}
                    value={form.pickupOfficeId}
                    onChange={(e) =>
                      setForm((f) => ({ ...f, pickupOfficeId: e.target.value }))
                    }
                  >
                    <option className={optionCls} value="">{t('cart.pickupOfficeSelect')}</option>
                    {AKIS_OFFICE_GROUPS.map((group) => (
                      <optgroup className={optionCls} key={group.city} label={group.city}>
                        {group.offices.map((office) => (
                          <option className={optionCls} key={office.id} value={office.id}>
                            {office.name}
                          </option>
                        ))}
                      </optgroup>
                    ))}
                  </select>
                </label>
                {pickupOffice && (
                  <p className="rounded-lg border border-white/10 bg-white/5 px-3 py-2 text-xs text-slate-300">
                    📍 {pickupOffice.address}, {pickupOffice.city}
                  </p>
                )}
                <p className="text-xs text-slate-500">
                  {t('cart.pickupOfficeHint')} AKIS Express: {AKIS_PHONE}.
                </p>
              </section>
            ) : (
              /* Delivery address — AKIS home delivery and every UPS destination */
              <section className="space-y-3">
                <h3 className="text-sm font-bold text-white">{t('cart.shippingAddress')}</h3>
                <div className="grid grid-cols-2 gap-3">
                  <FieldInput
                    label={`${t('cart.city')} *`}
                    value={form.city}
                    onChange={upd('city')}
                    autoComplete="address-level2"
                  />
                  <FieldInput
                    label={`${t('cart.postalCode')} *`}
                    value={form.postalCode}
                    onChange={upd('postalCode')}
                    autoComplete="postal-code"
                  />
                </div>
                <FieldInput
                  label={`${t('cart.street')} *`}
                  value={form.street}
                  onChange={upd('street')}
                  autoComplete="address-line1"
                />
                <div className="grid grid-cols-3 gap-3">
                  <FieldInput
                    label={t('cart.building')}
                    value={form.building}
                    onChange={upd('building')}
                  />
                  <FieldInput
                    label={t('cart.floor')}
                    value={form.floor}
                    onChange={upd('floor')}
                  />
                  <FieldInput
                    label={t('cart.apartment')}
                    value={form.apartment}
                    onChange={upd('apartment')}
                  />
                </div>
                <FieldInput
                  label={t('cart.state')}
                  value={form.state}
                  onChange={upd('state')}
                  autoComplete="address-level1"
                />
              </section>
            )}

            {/* Coupon */}
            <section className="space-y-2">
              <h3 className="text-sm font-bold text-white">{t('cart.coupon')}</h3>
              {coupon ? (
                <div className="flex items-center justify-between rounded-lg border border-emerald-400/30 bg-emerald-400/10 px-3 py-2">
                  <span className="text-sm font-semibold text-emerald-300">
                    {coupon.code} · −{formatPrice(coupon.discountCents, 'eur')}
                  </span>
                  <button
                    type="button"
                    onClick={removeCoupon}
                    className="text-xs text-slate-300 hover:text-rose-300"
                  >
                    {t('cart.remove')}
                  </button>
                </div>
              ) : (
                <div className="flex gap-2">
                  <input
                    className={inputCls}
                    placeholder={t('cart.couponPlaceholder')}
                    value={couponCode}
                    onChange={(e) => setCouponCode(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault()
                        applyCoupon()
                      }
                    }}
                  />
                  <button
                    type="button"
                    onClick={applyCoupon}
                    disabled={couponLoading || !couponCode.trim()}
                    className="shrink-0 rounded-lg border border-white/20 px-4 text-sm font-semibold text-white transition hover:bg-white/10 disabled:opacity-50"
                  >
                    {couponLoading ? '…' : t('cart.couponApply')}
                  </button>
                </div>
              )}
              {couponMsg && <p className="text-xs text-rose-300">{couponMsg}</p>}
            </section>

            {/* Order summary */}
            <section className="rounded-xl border border-white/10 bg-white/5 p-4">
              <h3 className="mb-3 text-sm font-bold text-white">{t('cart.orderSummary')}</h3>
              <div className="space-y-1.5 text-sm">
                <Row
                  label={t('cart.subtotal')}
                  value={formatPrice(breakdown.subtotalCents, 'eur')}
                />
                {netGrams > 0 && (
                  <Row label={`⚖ ${t('cart.totalWeight')}`} value={formatWeight(netGrams)} />
                )}
                <Row
                  label={
                    breakdown.vatPercents.length
                      ? `${t('cart.vatIncluded')} (${breakdown.vatPercents.map((p) => `${p}%`).join(' + ')})`
                      : t('cart.vatIncluded')
                  }
                  value={formatPrice(breakdown.vatCents, 'eur')}
                />
                {breakdown.discountCents > 0 && (
                  <Row
                    label={`${t('cart.discount')}${coupon ? ` (${coupon.code})` : ''}`}
                    value={`−${formatPrice(breakdown.discountCents, 'eur')}`}
                    tone="discount"
                  />
                )}
                <Row
                  label={t('cart.shipping')}
                  value={
                    breakdown.shippingCents === 0
                      ? t('cart.shippingFree')
                      : formatPrice(breakdown.shippingCents, 'eur')
                  }
                  tone={breakdown.shippingCents === 0 ? 'free' : undefined}
                />
                <div className="my-2 border-t border-white/10" />
                <div className="flex items-center justify-between">
                  <span className="text-base font-bold text-white">{t('cart.total')}</span>
                  <span className="text-xl font-extrabold text-white">
                    {formatPrice(breakdown.totalCents, 'eur')}
                  </span>
                </div>
              </div>
            </section>
          </div>
        )}

        {/* ---------------- STEP 1 footer: summary + checkout ---------------- */}
        {items.length > 0 && step === 'cart' && (
          <div className="border-t border-white/10 px-5 py-4">
            {/* Subtotal — delivery is chosen on the next step (by country). */}
            <div className="mb-1 flex items-center justify-between">
              <span className="text-sm text-slate-400">{t('cart.subtotal')}</span>
              <span className="text-sm font-semibold text-white">
                {formatPrice(breakdown.subtotalCents, 'eur')}
              </span>
            </div>
            {netGrams > 0 && (
              <div className="mb-1 flex items-center justify-between">
                <span className="text-sm text-slate-400">⚖ {t('cart.totalWeight')}</span>
                <span className="text-sm font-semibold text-white">{formatWeight(netGrams)}</span>
              </div>
            )}
            <div className="mb-4 flex items-center justify-between">
              <span className="text-sm text-slate-400">{t('cart.shipping')}</span>
              <span className="text-xs text-slate-400">{t('cart.shippingAtCheckout')}</span>
            </div>

            <button
              type="button"
              onClick={goToDetails}
              className="w-full rounded-full bg-cyan-400 py-3 text-sm font-bold text-slate-900 transition hover:bg-cyan-300"
            >
              {t('cart.checkout')}
            </button>
          </div>
        )}

        {/* ---------------- STEP 2 footer: pay now ---------------- */}
        {items.length > 0 && step === 'details' && (
          <div className="border-t border-white/10 px-5 py-4">
            {error && (
              <p className="mb-3 rounded-lg bg-rose-500/15 px-3 py-2 text-xs text-rose-300">
                {error}
              </p>
            )}
            <div className="mb-3 flex items-center justify-between">
              <span className="text-sm font-bold text-white">{t('cart.total')}</span>
              <span className="text-xl font-extrabold text-white">
                {formatPrice(breakdown.totalCents, 'eur')}
              </span>
            </div>
            <button
              type="button"
              onClick={handlePay}
              disabled={loading}
              className="w-full rounded-full bg-cyan-400 py-3 text-sm font-bold text-slate-900 transition hover:bg-cyan-300 disabled:opacity-60"
            >
              {loading ? t('cart.redirecting') : t('cart.payNow')}
            </button>
            <p className="mt-2 text-center text-xs text-slate-500">
              {t('cart.securePayment')}
            </p>
          </div>
        )}
      </aside>
    </>
  )
}

/** Labelled text input used across the delivery form. */
function FieldInput({
  label,
  ...props
}: { label: string } & React.InputHTMLAttributes<HTMLInputElement>) {
  return (
    <label className="block">
      <span className="mb-1 block text-xs font-medium text-slate-400">{label}</span>
      <input className={inputCls} {...props} />
    </label>
  )
}

/** One line in the order summary. */
function Row({
  label,
  value,
  tone,
}: {
  label: string
  value: string
  tone?: 'discount' | 'free'
}) {
  const valueCls =
    tone === 'discount'
      ? 'text-emerald-300'
      : tone === 'free'
        ? 'font-bold text-emerald-400'
        : 'text-white'
  return (
    <div className="flex items-center justify-between">
      <span className="text-slate-400">{label}</span>
      <span className={`font-semibold ${valueCls}`}>{value}</span>
    </div>
  )
}
