import {
  createContext,
  useContext,
  useState,
  useEffect,
  useCallback,
  type ReactNode,
} from 'react'
import type { Product } from '../types'
import { fetchCheckoutStatus } from '../lib/api'

const STORAGE_KEY = 'discus-cart'
// The Stripe Checkout session the cart was last sent to. A card payment comes
// back to /checkout/success, which clears the cart. A bank-transfer buyer ends
// on Stripe's instructions page instead, so on the next visit the cart asks
// Stripe whether that checkout was completed and clears itself if so.
const PENDING_CHECKOUT_KEY = 'discus-pending-checkout'

/** Remember the checkout session the cart is about to be sent to. */
// eslint-disable-next-line react-refresh/only-export-components
export function rememberPendingCheckout(sessionId: string) {
  localStorage.setItem(PENDING_CHECKOUT_KEY, sessionId)
}

export interface CartItem {
  product: Product
  quantity: number
}

interface CartContextValue {
  items: CartItem[]
  add: (product: Product) => void
  setQuantity: (id: string, quantity: number) => void
  remove: (id: string) => void
  clear: () => void
  count: number
  totalCents: number
}

const CartContext = createContext<CartContextValue | null>(null)

/**
 * Single source of truth for the cart. Every consumer shares this state, so
 * clearing the cart on the checkout-success page also updates the navbar and
 * drawer immediately (previously each useCart() had its own isolated state).
 */
export function CartProvider({ children }: { children: ReactNode }) {
  const [items, setItems] = useState<CartItem[]>(() => {
    try {
      return JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '[]')
    } catch {
      return []
    }
  })

  useEffect(() => {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(items))
  }, [items])

  // Once per visit: settle the checkout the cart was last sent to. Complete
  // (paid, or a bank transfer under way) empties the cart. Expired only
  // forgets it. Open means the buyer came back without finishing, so the cart
  // stays as it is.
  useEffect(() => {
    const sessionId = localStorage.getItem(PENDING_CHECKOUT_KEY)
    if (!sessionId) return
    let cancelled = false
    void fetchCheckoutStatus(sessionId).then((result) => {
      if (cancelled || !result || result.status === 'open') return
      localStorage.removeItem(PENDING_CHECKOUT_KEY)
      if (result.status === 'complete') setItems([])
    })
    return () => {
      cancelled = true
    }
  }, [])

  const add = useCallback((product: Product) => {
    setItems((prev) => {
      const existing = prev.find((i) => i.product.id === product.id)
      if (existing) {
        return prev.map((i) =>
          i.product.id === product.id
            ? { ...i, quantity: i.quantity + 1 }
            : i,
        )
      }
      return [...prev, { product, quantity: 1 }]
    })
  }, [])

  const setQuantity = useCallback((id: string, quantity: number) => {
    setItems((prev) =>
      quantity <= 0
        ? prev.filter((i) => i.product.id !== id)
        : prev.map((i) =>
            i.product.id === id ? { ...i, quantity } : i,
          ),
    )
  }, [])

  const remove = useCallback((id: string) => {
    setItems((prev) => prev.filter((i) => i.product.id !== id))
  }, [])

  const clear = useCallback(() => {
    localStorage.removeItem(PENDING_CHECKOUT_KEY)
    setItems([])
  }, [])

  const count = items.reduce((n, i) => n + i.quantity, 0)
  const totalCents = items.reduce(
    (sum, i) => sum + i.product.priceCents * i.quantity,
    0,
  )

  return (
    <CartContext.Provider
      value={{ items, add, setQuantity, remove, clear, count, totalCents }}
    >
      {children}
    </CartContext.Provider>
  )
}

// eslint-disable-next-line react-refresh/only-export-components
export function useCart() {
  const ctx = useContext(CartContext)
  if (!ctx) throw new Error('useCart must be used within a CartProvider')
  return ctx
}
