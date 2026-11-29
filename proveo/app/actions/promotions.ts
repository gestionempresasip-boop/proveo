'use server'

import { createClient } from '@/lib/supabase/server'
import { revalidatePath } from 'next/cache'

export async function createProductAndPromote(
  product: { name: string; unit: string; cost_price: number; iva_rate: number; margin: number },
  promo: { label: string; notes: string | null; expiresAt: string | null },
): Promise<{ product: { id: string; name: string; unit: string }; promoted: boolean; visible: boolean; warning: string | null }> {
  const supabase = await createClient()
  const sb = supabase as any
  const { data: { session } } = await supabase.auth.getSession()
  if (!session) throw new Error('No autenticado')

  // price = coste × (1 + margen), sin IVA — igual que createProduct en products.ts
  const price = product.cost_price * (1 + product.margin)

  const { data: newProduct, error: pErr } = await sb.from('products').insert({
    name: product.name.trim(),
    unit: product.unit,
    price,
    cost_price: product.cost_price,
    margin: product.margin,
    iva_rate: product.iva_rate,
    // Nace oculto y se activa cuando ya tiene su ficha de stock, igual que en createProduct
    is_active: false,
    visibility: 'todos',
    pending_review: !(product.cost_price > 0 && product.margin > 0),
  }).select('id, name, unit').single()

  if (pErr) throw new Error(pErr.message)

  // Sin ficha de stock se podría pedir sin límite: se queda oculto y sin promoción.
  // Con el producto ya creado no se lanza error, para que no lo creen dos veces: se avisa.
  let visible = false
  let promoted = false
  let warning: string | null = null
  const stockRow = await sb.from('nave_inventory').insert({ product_id: newProduct.id, current_stock: 0, min_stock: 0 })
  if (stockRow.error) {
    warning = 'El producto se ha creado OCULTO y sin promoción porque no se pudo crear su ficha de stock. Pon su cantidad en la pantalla de Stock, hazlo visible en Productos y añádelo aquí a promociones.'
  } else {
    const shown = await sb.from('products').update({ is_active: true }).eq('id', newProduct.id)
    if (shown.error) {
      warning = 'El producto se ha creado, pero sigue OCULTO y sin promoción. Hazlo visible en Productos y añádelo aquí a promociones.'
    } else {
      visible = true
      const { error: promoErr } = await sb.from('promotions').insert({
        product_id: newProduct.id,
        label: promo.label.trim(),
        notes: promo.notes?.trim() || null,
        expires_at: promo.expiresAt || null,
        created_by: session.user.id,
      })
      if (promoErr) warning = 'El producto se ha creado, pero no se ha añadido a promociones. Añádelo con «Añadir producto existente a promoción».'
      else promoted = true
    }
  }

  revalidatePath('/promociones')
  revalidatePath('/catalogo')
  revalidatePath('/admin/productos')
  revalidatePath('/inventario')

  return { product: newProduct, promoted, visible, warning }
}

export async function upsertPromotion(
  productId: string,
  label: string,
  notes: string | null,
  expiresAt: string | null,
) {
  const supabase = await createClient()
  const sb = supabase as any
  const { data: { session } } = await supabase.auth.getSession()
  if (!session) throw new Error('No autenticado')

  const { error } = await sb.from('promotions').upsert(
    {
      product_id: productId,
      label: label.trim(),
      notes: notes?.trim() || null,
      expires_at: expiresAt || null,
      created_by: session.user.id,
      created_at: new Date().toISOString(),
    },
    { onConflict: 'product_id' },
  )
  if (error) throw error

  revalidatePath('/promociones')
  revalidatePath('/catalogo')
}

export async function removePromotion(id: string) {
  const supabase = await createClient()
  const sb = supabase as any
  const { error } = await sb.from('promotions').delete().eq('id', id)
  if (error) throw error

  revalidatePath('/promociones')
  revalidatePath('/catalogo')
}
