'use server'

import { createClient } from '@/lib/supabase/server'
import { revalidatePath } from 'next/cache'
import { assertUnlocked } from '@/lib/gateGuard'
import { getAuthProfile } from '@/lib/supabase/helpers'
import { createAdminClient } from '@/lib/supabase/admin'

// 0 % es un IVA válido (exento): solo se usa el 10 % si el formulario no trae ningún valor
function parseIva(v: FormDataEntryValue | null): number {
  if (v === null || String(v).trim() === '') return 0.10
  const n = Number(v)
  return Number.isFinite(n) && n >= 0 ? n : 0.10
}

function computePrice(costPrice: number, margin: number, priceOverride: number, priceManual: number): number {
  if (priceOverride > 0) return priceOverride
  if (costPrice > 0) return costPrice * (1 + margin)
  return priceManual
}

async function syncProductCategories(sb: any, productId: string, categoryIds: string[]) {
  const del = await sb.from('product_category_links').delete().eq('product_id', productId)
  if (del.error) throw new Error(`No se pudieron guardar las categorías: ${del.error.message}`)
  if (categoryIds.length > 0) {
    const ins = await sb.from('product_category_links').insert(
      categoryIds.map(category_id => ({ product_id: productId, category_id }))
    )
    if (ins.error) throw new Error(`No se pudieron guardar las categorías: ${ins.error.message}`)
  }
}

export async function createProduct(formData: FormData) {
  await assertUnlocked('productos')
  const supabase = await createClient()
  const sb = supabase as any

  const name = formData.get('name') as string
  const unit = formData.get('unit') as string
  const category_ids = formData.getAll('category_ids') as string[]
  const category_id = category_ids[0] ?? null
  const description = formData.get('description') as string || null
  const image_url = (formData.get('image_url') as string)?.trim() || null

  const cost_price = Number(formData.get('cost_price')) || 0
  const margin     = Number(formData.get('margin'))     || 0  // decimal e.g. 0.25
  const iva_rate   = parseIva(formData.get('iva_rate'))
  const price_override = Number(formData.get('price_override')) || 0
  const price_manual   = Number(formData.get('price')) || 0
  const price = computePrice(cost_price, margin, price_override, price_manual)

  const allows_box_order = formData.get('allows_box_order') === 'true'
  const box_units = Number(formData.get('box_units')) || null
  const box_label = formData.get('box_label') === 'bolsa' ? 'bolsa' : 'caja'

  const { data: product, error } = await sb.from('products').insert({
    name, price, unit,
    category_id,
    description,
    image_url: image_url || null,
    cost_price: cost_price || null,
    margin: margin || null,
    iva_rate,
    // Nace oculto y se activa cuando ya tiene su ficha de stock (más abajo)
    is_active: false,
    visibility: 'todos',
    pending_review: !(cost_price > 0 && margin > 0),
    allows_box_order,
    box_units: allows_box_order ? box_units : null,
    box_label,
  }).select().single()

  if (error) throw new Error(error.message)
  const warnings: string[] = []
  if (product) {
    // Sin esta fila, el catálogo trata al producto como "sin límite de
    // stock" (en vez de "0 en stock") y deja pedirlo antes de que la nave
    // lo reponga. Arranca siempre en 0 hasta que se indique stock real.
    // Si no se puede crear, el producto se queda oculto y se avisa.
    const stockRow = await sb.from('nave_inventory').insert({ product_id: product.id, current_stock: 0, min_stock: 0 })
    if (stockRow.error) {
      warnings.push('El producto se ha creado OCULTO porque no se pudo crear su ficha de stock. Pon su cantidad en la pantalla de Stock y después hazlo visible.')
    } else {
      const shown = await sb.from('products').update({ is_active: true }).eq('id', product.id)
      if (shown.error) warnings.push('El producto se ha creado, pero sigue OCULTO. Hazlo visible desde la lista.')
    }
    // El producto ya está creado: si fallan las categorías o la tanda se avisa sin lanzar error, para que no lo creen dos veces
    try { await syncProductCategories(sb, product.id, category_ids) }
    catch { warnings.push('No se han guardado las categorías del producto. Ábrelo desde la lista y vuelve a marcarlas.') }
    const tanda = readTandaFields(formData)
    if (tanda && Object.values(tanda).some(v => v != null)) {
      try { await saveInternalNotes(sb, product.id, '', tanda) }
      catch { warnings.push('No se ha guardado la tanda del producto. Ábrelo desde la lista y vuelve a escribirla.') }
    }
  }
  revalidatePath('/admin/productos')
  return { warning: warnings.length > 0 ? warnings.join(' ') : null }
}

// Datos de la tanda que trae el formulario: cada campo solo llega si existe su columna en la base de datos
function readTandaFields(formData: FormData): Record<string, unknown> | null {
  if (!formData.has('batch_units') && !formData.has('labor_hours')) return null
  const tanda: Record<string, unknown> = { batch_units: positiveOrNull(formData.get('batch_units')), labor_hours: positiveOrNull(formData.get('labor_hours')) }
  // Coste total de la tanda
  if (formData.has('batch_cost')) tanda.batch_cost = positiveOrNull(formData.get('batch_cost'))
  // Coste del envase por unidad (bolsa, barqueta…)
  if (formData.has('packaging_cost')) tanda.packaging_cost = positiveOrNull(formData.get('packaging_cost'))
  // Ingredientes y envasado
  if (formData.has('batch_detail')) tanda.batch_detail = parseBatchDetail(formData.get('batch_detail'))
  return tanda
}

// Notas internas (solo nave): viven en su propia tabla con RLS para que ningún restaurante pueda leerlas.
// Si el formulario trae la tanda y las horas (batch_units / labor_hours) se guardan en la misma fila.
async function saveInternalNotes(sb: any, productId: string, notes: string, labor: Record<string, unknown> | null) {
  const text = notes.trim()
  const hasLabor = !!labor && Object.values(labor).some(v => v != null)
  const { data: { user } } = await sb.auth.getUser()
  const row = { product_id: productId, notes: text, updated_at: new Date().toISOString(), updated_by: user?.id ?? null, ...(labor ?? {}) }
  // Con todo vacío no se crea fila, pero la que haya no se borra: solo cambian los campos que trae el formulario
  const res = (text || hasLabor)
    ? await sb.from('product_internal_notes').upsert(row, { onConflict: 'product_id' })
    : await sb.from('product_internal_notes').update(row).eq('product_id', productId)
  if (res.error) throw new Error('El producto se guardó, pero no las notas internas ni la tanda (falta ejecutar el SQL en Supabase).')
}

// Ingredientes de la tanda y datos del envasado (JSON del formulario). Se valida y se recorta lo que venga.
function parseBatchDetail(raw: FormDataEntryValue | null) {
  const text = String(raw ?? '').trim()
  if (!text) return null
  try {
    const d = JSON.parse(text) as Record<string, unknown>
    const str = (v: unknown, n: number) => String(v ?? '').slice(0, n)
    const unitOf = (v: unknown, allowed: string[], fallback: string) => (typeof v === 'string' && allowed.includes(v) ? v : fallback)
    const rows = Array.isArray(d.items) ? (d.items as Record<string, unknown>[]).slice(0, 40) : []
    const items = rows.map(i => ({ name: str(i?.name, 80), qty: str(i?.qty, 20), unit: unitOf(i?.unit, ['kg', 'g', 'l', 'ml', 'ud'], 'kg'), cost: str(i?.cost, 20) }))
    const packRows = Array.isArray(d.packs) ? (d.packs as Record<string, unknown>[]).slice(0, 20) : []
    const packs = packRows.map(p => ({ n: str(p?.n, 20), qty: str(p?.qty, 20), unit: unitOf(p?.unit, ['g', 'kg', 'ml', 'l', 'ud'], 'g'), cost: str(p?.cost, 20) }))
    const out = {
      items,
      prodQty: str(d.prodQty, 20), prodUnit: unitOf(d.prodUnit, ['kg', 'l', 'ud'], 'kg'),
      packQty: str(d.packQty, 20), packUnit: unitOf(d.packUnit, ['g', 'kg', 'ml', 'l', 'ud'], 'g'),
      packs, envN: str(d.envN, 20), envEach: str(d.envEach, 20),
    }
    return items.length > 0 || out.prodQty || out.packQty || packs.length > 0 || out.envN || out.envEach ? out : null
  } catch { return null }
}

const positiveOrNull = (v: FormDataEntryValue | null) => {
  const n = Number(String(v ?? '').replace(',', '.'))
  return Number.isFinite(n) && n > 0 ? n : null
}

export async function updateProduct(productId: string, formData: FormData) {
  await assertUnlocked('productos')
  const supabase = await createClient()
  const sb = supabase as any

  const name = formData.get('name') as string
  const unit = formData.get('unit') as string
  const category_ids = formData.getAll('category_ids') as string[]
  const category_id = category_ids[0] ?? null
  const description = formData.get('description') as string || null
  const image_url = (formData.get('image_url') as string)?.trim() || null
  const min_order_quantity = Number(formData.get('min_order_quantity')) || 1
  const order_increment = Number(formData.get('order_increment')) || 1

  const cost_price = Number(formData.get('cost_price')) || 0
  const margin     = Number(formData.get('margin'))     || 0
  const iva_rate   = parseIva(formData.get('iva_rate'))
  const price_override = Number(formData.get('price_override')) || 0
  const price_manual   = Number(formData.get('price')) || 0
  const price = computePrice(cost_price, margin, price_override, price_manual)

  const allows_box_order = formData.get('allows_box_order') === 'true'
  const box_units = Number(formData.get('box_units')) || null
  const box_label = formData.get('box_label') === 'bolsa' ? 'bolsa' : 'caja'

  const updates: Record<string, unknown> = {
    name, price, unit,
    category_id,
    description,
    image_url: image_url || null,
    min_order_quantity,
    order_increment,
    cost_price: cost_price || null,
    margin: margin || null,
    iva_rate,
    allows_box_order,
    box_units: allows_box_order ? box_units : null,
    box_label,
  }
  // El estado "pendiente" se recalcula en cada edición de precio: si falta
  // coste o margen vuelve arriba, aunque el producto ya estuviera categorizado.
  // Solo se toca si el formulario trae los campos de precio (vista nave).
  if (formData.has('cost_price')) updates.pending_review = !(cost_price > 0 && margin > 0)

  const { error } = await sb.from('products').update(updates).eq('id', productId)

  if (error) throw new Error(error.message)
  await syncProductCategories(sb, productId, category_ids)
  if (formData.has('internal_notes')) {
    await saveInternalNotes(sb, productId, String(formData.get('internal_notes') ?? ''), readTandaFields(formData))
  }
  revalidatePath('/admin/productos')
}

export async function toggleProductActive(productId: string, isActive: boolean) {
  await assertUnlocked('productos')
  const supabase = await createClient()
  await (supabase as any)
    .from('products')
    .update({ is_active: !isActive })
    .eq('id', productId)
  revalidatePath('/admin/productos')
}

// Quién ve un producto: todos los restaurantes, solo algunos concretos, o ninguno (oculto).
// La tabla de accesos solo la puede escribir un admin por RLS, así que se escribe con la clave de
// servicio DESPUÉS de comprobar que quien llama es admin o de la nave. Los clientes externos no
// dependen de esto: sus productos se asignan en la pestaña Clientes.
export async function setProductVisibility(productId: string, mode: 'todos' | 'algunos' | 'oculto', orgIds: string[] = []) {
  await assertUnlocked('productos')
  const profile = await getAuthProfile()
  if (!(profile.role === 'admin' || (profile.role === 'nave_manager' && profile.organizations.type === 'nave'))) throw new Error('Sin permisos')
  const admin = createAdminClient() as any

  if (mode === 'algunos') {
    if (orgIds.length === 0) throw new Error('Elige al menos un restaurante')
    // Solo restaurantes del grupo (no clientes externos)
    const { data: orgs } = await admin.from('organizations').select('id').eq('type', 'restaurante').eq('is_external', false).in('id', orgIds)
    const valid = (orgs ?? []).map((o: { id: string }) => o.id)
    if (valid.length === 0) throw new Error('Restaurantes no válidos')
    const up = await admin.from('products').update({ is_active: true, visibility: 'restringido' }).eq('id', productId)
    if (up.error) throw new Error(up.error.message)
    const del = await admin.from('product_restaurant_access').delete().eq('product_id', productId)
    if (del.error) throw new Error(del.error.message)
    const ins = await admin.from('product_restaurant_access').insert(valid.map((organization_id: string) => ({ product_id: productId, organization_id })))
    if (ins.error) throw new Error(ins.error.message)
  } else if (mode === 'todos') {
    const up = await admin.from('products').update({ is_active: true, visibility: 'todos' }).eq('id', productId)
    if (up.error) throw new Error(up.error.message)
    await admin.from('product_restaurant_access').delete().eq('product_id', productId)
  } else {
    const up = await admin.from('products').update({ is_active: false }).eq('id', productId)
    if (up.error) throw new Error(up.error.message)
  }
  revalidatePath('/admin/productos')
}

export async function approveProductWithoutCost(productId: string) {
  await assertUnlocked('productos')
  const supabase = await createClient()
  const { error } = await (supabase as any)
    .from('products')
    .update({ pending_review: false })
    .eq('id', productId)
  if (error) throw new Error(error.message)
  revalidatePath('/admin/productos')
}

export async function softDeleteProduct(productId: string) {
  await assertUnlocked('productos', 'stock')
  const supabase = await createClient()
  await (supabase as any)
    .from('products')
    .update({ deleted_at: new Date().toISOString(), is_active: false })
    .eq('id', productId)
  revalidatePath('/admin/productos')
  revalidatePath('/inventario')
}

export async function bulkSoftDeleteProducts(productIds: string[]) {
  await assertUnlocked('productos', 'stock')
  if (productIds.length === 0) return { deleted: 0 }
  const supabase = await createClient()
  const { error } = await (supabase as any)
    .from('products')
    .update({ deleted_at: new Date().toISOString(), is_active: false })
    .in('id', productIds)
  if (error) throw new Error(error.message)
  revalidatePath('/admin/productos')
  revalidatePath('/inventario')
  return { deleted: productIds.length }
}

// ── Category actions ─────────────────────────────────────────────────────────

const DEFAULT_CATEGORIES = [
  { name: 'Elaboraciones nave',   color: '#1B4332', order_index: 1 },
  { name: 'Carnes y aves',        color: '#DC2626', order_index: 2 },
  { name: 'Pescados y mariscos',  color: '#0EA5E9', order_index: 3 },
  { name: 'Frutas',               color: '#F97316', order_index: 4 },
  { name: 'Verduras y hortalizas',color: '#16A34A', order_index: 5 },
  { name: 'Lácteos y huevos',     color: '#F59E0B', order_index: 6 },
  { name: 'Vinos y bebidas',      color: '#7C3AED', order_index: 7 },
  { name: 'Secos y conservas',    color: '#78716C', order_index: 8 },
  { name: 'Salsas y condimentos', color: '#CA8A04', order_index: 9 },
  { name: 'Panadería y masas',    color: '#D97706', order_index: 10 },
  { name: 'Utillaje y menaje',    color: '#64748B', order_index: 11 },
  { name: 'Uniformes y ropa',     color: '#374151', order_index: 12 },
]

export async function seedDefaultCategories() {
  await assertUnlocked('productos')
  const supabase = await createClient()
  const sb = supabase as any

  const { data: existing } = await sb.from('product_categories').select('name')
  const existingNames = new Set((existing ?? []).map((c: { name: string }) => c.name))

  const toInsert = DEFAULT_CATEGORIES.filter(c => !existingNames.has(c.name))
  if (toInsert.length > 0) {
    await sb.from('product_categories').insert(toInsert)
  }
  revalidatePath('/admin/productos')
}

export async function createCategory(formData: FormData) {
  await assertUnlocked('productos')
  const supabase = await createClient()
  const sb = supabase as any
  const name = (formData.get('name') as string).trim()
  const color = (formData.get('color') as string) || '#6B7280'
  if (!name) throw new Error('Nombre requerido')
  await sb.from('product_categories').insert({ name, color, order_index: 99 })
  revalidatePath('/admin/productos')
}

export async function deleteCategory(categoryId: string) {
  await assertUnlocked('productos')
  const supabase = await createClient()
  const sb = supabase as any
  // unlink products from this category before deleting
  await sb.from('products').update({ category_id: null }).eq('category_id', categoryId)
  await sb.from('product_categories').delete().eq('id', categoryId)
  revalidatePath('/admin/productos')
}

export async function updateCategory(categoryId: string, formData: FormData) {
  await assertUnlocked('productos')
  const supabase = await createClient()
  const sb = supabase as any
  const name = (formData.get('name') as string).trim()
  const color = (formData.get('color') as string) || '#6B7280'
  if (!name) throw new Error('Nombre requerido')
  await sb.from('product_categories').update({ name, color }).eq('id', categoryId)
  revalidatePath('/admin/productos')
}

// Fusiona dos categorías: mueve todos los productos de "fromId" a "toId"
// (tanto la categoría principal como la tabla puente) y borra "fromId".
export async function mergeCategories(fromId: string, toId: string) {
  await assertUnlocked('productos')
  if (fromId === toId) return
  const supabase = await createClient()
  const sb = supabase as any

  const { error: err1 } = await sb.from('products').update({ category_id: toId }).eq('category_id', fromId)
  if (err1) throw new Error(err1.message)

  const { data: links } = await sb.from('product_category_links').select('product_id').eq('category_id', fromId)
  await sb.from('product_category_links').delete().eq('category_id', fromId)
  if (links?.length) {
    const { error: err2 } = await sb.from('product_category_links').upsert(
      links.map((l: any) => ({ product_id: l.product_id, category_id: toId })),
      { onConflict: 'product_id,category_id', ignoreDuplicates: true }
    )
    if (err2) throw new Error(err2.message)
  }

  const { error: err3 } = await sb.from('product_categories').delete().eq('id', fromId)
  if (err3) throw new Error(err3.message)
  revalidatePath('/admin/productos')
}

export type BulkPricingField = 'precio_final' | 'coste' | 'margen'
export type BulkPricingMode = 'fixed' | 'percent'

// Modifica precio final (con IVA), precio de coste o margen de varios
// productos a la vez, sumando una cantidad fija o un porcentaje.
// Devuelve cuántos productos se actualizaron y cuántos se saltaron
// (coste/margen no aplican a productos sin coste puesto).
export async function bulkAdjustPricing(
  productIds: string[],
  field: BulkPricingField,
  mode: BulkPricingMode,
  value: number,
) {
  await assertUnlocked('productos')
  if (productIds.length === 0 || !value) return { updated: 0, skipped: 0 }
  const supabase = await createClient()
  const sb = supabase as any

  const { data: products } = await sb
    .from('products')
    .select('id, price, cost_price, margin, iva_rate')
    .in('id', productIds)

  let skipped = 0
  const updates = (products ?? []).map((p: any) => {
    const iva = Number(p.iva_rate) || 0
    const cost = Number(p.cost_price) || 0
    const margin = Number(p.margin) || 0
    const currentPrice = Number(p.price) || 0

    if (field === 'precio_final') {
      const currentFinal = currentPrice * (1 + iva)
      const newFinal = mode === 'fixed' ? currentFinal + value : currentFinal * (1 + value / 100)
      const newPrice = Math.max(0, newFinal) / (1 + iva)
      // Con coste, el margen se actualiza a lo que sale con el precio nuevo (si no, al abrir la ficha
      // el precio volvería a coste × margen antiguo). Solo si cabe en la columna y no es negativo.
      const impliedMargin = cost > 0 ? newPrice / cost - 1 : null
      if (impliedMargin != null && impliedMargin >= 0 && impliedMargin < 9.9999) {
        return { id: p.id, price: Math.max(0, newPrice), margin: Math.round(impliedMargin * 10000) / 10000 }
      }
      return { id: p.id, price: Math.max(0, newPrice) }
    }
    if (field === 'coste') {
      if (cost <= 0) { skipped++; return null }
      const newCost = mode === 'fixed' ? cost + value : cost * (1 + value / 100)
      const safeCost = Math.max(0, newCost)
      return { id: p.id, cost_price: safeCost, price: safeCost * (1 + margin) }
    }
    // margen — value en puntos porcentuales (fixed) o % relativo (percent)
    if (cost <= 0) { skipped++; return null }
    const newMargin = mode === 'fixed' ? margin + value / 100 : margin * (1 + value / 100)
    const safeMargin = Math.max(0, newMargin)
    return { id: p.id, margin: safeMargin, price: cost * (1 + safeMargin) }
  }).filter(Boolean) as { id: string; [key: string]: unknown }[]

  await Promise.all(updates.map(u => {
    const { id, ...rest } = u
    return sb.from('products').update(rest).eq('id', id)
  }))

  revalidatePath('/admin/productos')
  return { updated: updates.length, skipped }
}

// Mueve todos los productos de una categoría a otra (sin borrar la categoría de origen)
export async function moveProductsToCategory(productIds: string[], targetCategoryId: string) {
  await assertUnlocked('productos')
  if (productIds.length === 0) return
  const supabase = await createClient()
  const sb = supabase as any

  const { error: err1 } = await sb.from('products').update({ category_id: targetCategoryId }).in('id', productIds)
  if (err1) throw new Error(err1.message)

  await sb.from('product_category_links').delete().in('product_id', productIds).neq('category_id', targetCategoryId)
  const { error: err2 } = await sb.from('product_category_links').upsert(
    productIds.map(product_id => ({ product_id, category_id: targetCategoryId })),
    { onConflict: 'product_id,category_id', ignoreDuplicates: true }
  )
  if (err2) throw new Error(err2.message)
  revalidatePath('/admin/productos')
}
