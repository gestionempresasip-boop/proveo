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
// genérico). Solo se aplica un producto si el sistema sigue teniendo lo mismo
// que tenía al contarlo (expectedQty). Si se ha movido (un pedido, por
// ejemplo), no se toca: aplicar lo contado desharía ese movimiento. Se ajusta
// con la diferencia (contado − esperado), así un movimiento que entre en ese
// mismo instante se conserva.
export async function applyStockCount(entries: { productId: string; countedQty: number; expectedQty: number }[]) {
  await assertUnlocked('stock')
  // done: ya están como se contaron; la tablet los quita del recuento para no repetirlos nunca
  const done: string[] = []
  if (entries.length === 0) return { applied: 0, done, moved: 0, failed: 0 }
  const supabase = await createClient()
  const sb = supabase as any

  // Sin el stock actual no se puede comprobar nada: si la lectura falla, aquí se corta y no se aplica
  const current = await readCountStock()

  let moved = 0
  let failed = 0
  const toApply: { productId: string; delta: number }[] = []
  for (const e of entries) {
    const now = current[e.productId] ?? 0
    if (now !== e.expectedQty) moved++
    else if (e.countedQty === now) done.push(e.productId)
    // Sin ficha de stock no hay dónde guardarlo: se queda en el recuento en vez de darlo por aplicado
    else if (!(e.productId in current)) failed++
    else toApply.push({ productId: e.productId, delta: e.countedQty - e.expectedQty })
  }

  const results: boolean[] = await Promise.all(
    toApply.map(async e => {
      try { return !(await sb.rpc('adjust_nave_stock', { p_product_id: e.productId, p_delta: e.delta, p_reason: 'recuento' })).error }
      catch { return false }
    })
  )
  const saved = toApply.filter((_, i) => results[i])
  done.push(...saved.map(e => e.productId))
  failed += toApply.length - saved.length

  const decreased = saved.filter(e => e.delta < 0).map(e => e.productId)
  if (decreased.length > 0) checkAndNotifyLowStock(decreased).catch(() => {})

  revalidatePath('/inventario')
  return { applied: saved.length, done, moved, failed }
}
