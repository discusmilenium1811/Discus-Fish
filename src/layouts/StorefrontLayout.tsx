import { useEffect, useState } from 'react'
import { Outlet, useNavigate } from 'react-router-dom'
import { Navbar } from '../components/Navbar'
import { Footer } from '../components/Footer'
import { CartDrawer } from '../components/CartDrawer'
import { LanguageDrawer } from '../components/LanguageDrawer'
import { AccountDrawer } from '../components/AccountDrawer'
import { AuthModal, type AuthMode } from '../components/AuthModal'
import { useCart } from '../hooks/useCart'
import { useAuth } from '../auth/AuthContext'
import { fetchProducts } from '../lib/api'
import { sampleProducts } from '../data/sampleProducts'
import type { Product } from '../types'

/** Data shared with every storefront page via the router Outlet. */
export interface StorefrontContext {
  products: Product[]
  addToCart: (product: Product) => void
}

export function StorefrontLayout() {
  const cart = useCart()
  const navigate = useNavigate()
  const { isBusinessApproved, recovery, clearRecovery } = useAuth()
  const [products, setProducts] = useState<Product[]>(sampleProducts)
  const [cartOpen, setCartOpen] = useState(false)
  const [languageOpen, setLanguageOpen] = useState(false)
  const [accountOpen, setAccountOpen] = useState(false)
  const [authOpen, setAuthOpen] = useState(false)
  const [authMode, setAuthMode] = useState<AuthMode>('login')

  // Load the live catalog; fall back to sample data if the API isn't up yet.
  // Re-runs when the account's approved-business status changes so prices swap
  // between retail and wholesale on login / logout / approval.
  useEffect(() => {
    fetchProducts(isBusinessApproved)
      .then((data) => {
        if (Array.isArray(data) && data.length > 0) setProducts(data)
      })
      .catch(() => {
        /* keep sample data */
      })
  }, [isBusinessApproved])

  // Arriving via the reset-password email link puts the app into a recovery
  // session — force the "set a new password" modal open so the user can finish.
  useEffect(() => {
    if (!recovery) return
    // Defer out of the effect body so the state update doesn't run synchronously
    // (repo lint rule react-hooks/set-state-in-effect).
    const timer = window.setTimeout(() => {
      setAuthMode('updatePassword')
      setAuthOpen(true)
    }, 0)
    return () => window.clearTimeout(timer)
  }, [recovery])

  const ctx: StorefrontContext = { products, addToCart: cart.add }

  return (
    <div className="min-h-screen bg-slate-950/35 text-slate-100">
      <Navbar
        cartCount={cart.count}
        onCartClick={() => setCartOpen(true)}
        onLoginClick={() => {
          setAuthMode('login')
          setAuthOpen(true)
        }}
        onAccountClick={() => setAccountOpen(true)}
        onLanguageClick={() => setLanguageOpen(true)}
        onCatalogClick={() => navigate('/Cataloge/Products')}
      />
      <main>
        <Outlet context={ctx} />
      </main>
      <Footer />

      <CartDrawer
        open={cartOpen}
        onClose={() => setCartOpen(false)}
        items={cart.items}
        totalCents={cart.totalCents}
        onSetQuantity={cart.setQuantity}
        onRemove={cart.remove}
        onClear={cart.clear}
        products={products}
      />
      <LanguageDrawer open={languageOpen} onClose={() => setLanguageOpen(false)} />
      <AccountDrawer
        open={accountOpen}
        onClose={() => setAccountOpen(false)}
        onAuthClick={(mode) => {
          setAuthMode(mode)
          setAuthOpen(true)
        }}
        onAdminClick={() => navigate('/admin')}
      />
      <AuthModal
        open={authOpen}
        mode={authMode}
        onClose={() => {
          setAuthOpen(false)
          // Leaving the recovery modal ends the recovery flow; the MFA gate (if
          // any) then re-asserts on the now-authenticated session.
          if (recovery) clearRecovery()
        }}
        onModeChange={setAuthMode}
      />
    </div>
  )
}
