'use server'

import { createClient } from '@/lib/supabase/server'
import { revalidatePath } from 'next/cache'
import { checkAndNotifyLowStock } from '@/lib/notifications/lowStock'
import { assertUnlocked } from '@/lib/gateGuard'
import { fetchAll } from '@/lib/fetchAll'

// Stock que tiene el sistema ahora mismo, para la revisión del recuento (solo lee). La pantalla del recuento puede
// llevar rato abierta y mientras tanto entrar un pedido. Se lee la tabla entera por tramos: una lista con cientos
// de productos no cabe en la dirección de la consulta.
export async function readCountStock(): Promise<Record<string, number>> {
  await assertUnlocked('stock')
  const supabase = await createClient()
  const sb = supabase as any
  const rows = await fetchAll<{ product_id: string; current_stock: number }>((from, to) =>
    sb.from('nave_inventory').select('product_id, current_stock').order('product_id').range(from, to))
  return Object.fromEntries(rows.map(r => [r.product_id, Number(r.current_stock)]))
}

// Aplica un recuento físico: para cada producto contado, ajusta el stock a
// la cantidad real contada (vía adjust_nave_stock, para que quede en el
// historial de movimientos con motivo 'recuento' y no como "ajuste_manual"
// genérico). Se relee el stock actual justo antes de aplicar — si alguien
// más lo cambió entre que se abrió el recuento y se confirmó (un pedido,
// por ejemplo), el delta se calcula sobre el valor real más reciente, no
// sobre uno ya desfasado.
export async function applyStockCount(entries: { productId: string; countedQty: number }[]) {
  await assertUnlocked('stock')
  if (entries.length === 0) return { applied: 0 }
  const supabase = await createClient()
  const sb = supabase as any

  const ids = entries.map(e => e.productId)
  const { data: current, error: readError } = await sb.from('nave_inventory').select('product_id, current_stock').in('product_id', ids)
  // Sin el stock actual no se puede calcular la diferencia: se tomaría como 0 y lo contado se sumaría encima
  if (readError) throw new Error('No se pudo leer el stock actual: el recuento no se ha aplicado.')
  const currentById = new Map<string, number>((current ?? []).map((r: any) => [r.product_id, Number(r.current_stock)]))

  const toApply = entries
    .map(e => ({ productId: e.productId, delta: e.countedQty - (currentById.get(e.productId) ?? 0) }))
    .filter(e => e.delta !== 0)

  const results: { error: unknown }[] = await Promise.all(
    toApply.map(e => sb.rpc('adjust_nave_stock', { p_product_id: e.productId, p_delta: e.delta, p_reason: 'recuento' }))
  )
  const saved = toApply.filter((_, i) => !results[i].error)

  const decreased = saved.filter(e => e.delta < 0).map(e => e.productId)
  if (decreased.length > 0) checkAndNotifyLowStock(decreased).catch(() => {})

  revalidatePath('/inventario')
  // Si falla alguno hay que avisar, para que la tablet conserve el recuento. Repetirlo es seguro: la diferencia
  // se vuelve a calcular sobre el stock actual, así que lo que ya se guardó no se aplica dos veces.
  if (saved.length < toApply.length) {
    throw new Error(`No se pudieron guardar ${toApply.length - saved.length} de ${toApply.length} productos del recuento.`)
  }
  return { applied: toApply.length }
}
