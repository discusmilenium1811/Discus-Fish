export interface Product {
  id: string
  slug: string
  name: string
  description: string
  details?: string | null
  priceCents: number
  currency: string
  imageUrl?: string | null
  images?: string[]
  weightGrams?: number | null
  stock: number
  isActive: boolean
  isComingSoon?: boolean
  categoryName?: string | null
  categorySlug?: string | null
  /** VAT rate (%) inside the VAT-inclusive price, from the product's category. */
  vatPercent?: number | null
}
