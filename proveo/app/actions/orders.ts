'use server'

import { createClient } from '@/lib/supabase/server'
import { revalidatePath } from 'next/cache'
import { checkAndNotifyLowStock } from '@/lib/notifications/lowStock'
import { notifyOrderStatus, notifyReturnReceived } from '@/lib/notifications/appNotify'
import { inBackground } from '@/lib/notifications/background'

// Tipo de organización de quien ejecuta la acción (para saber a quién avisar).
async function actorOrgType(): Promise<'nave' | 'restaurante' | null> {
  try {
    const supabase = await createClient()
    // getSession (sin llamada de red): el middleware ya validó la sesión en esta petición
    const { data: { session } } = await supabase.auth.getSession()
    const user = session?.user
    if (!user) return null
    const { data } = await (supabase as any).from('profiles').select('organizations(type)').eq('id', user.id).single()
    return data?.organizations?.type === 'nave' ? 'nave' : 'restaurante'
  } catch {
    return null
  }
}

// 3 estados simplificados. Los viejos (en_preparacion, listo, entregado)
// se mapean en la UI pero se intentan escribir como nuevos si la BD ya migró.
export type OrderStatus = 'pendiente' | 'hecho' | 'enviado' | 'cancelado'

export async function updateOrderStatus(orderId: string, newStatus: OrderStatus) {
  const supabase = await createClient()
  const sb = supabase as any

  // Only fetch current status when cancelling (to avoid double-restocking stock)
  let wasAlreadyCancelled = false
  if (newStatus === 'cancelado') {
    const { data: current } = await sb.from('orders').select('status').eq('id', orderId).single()
    wasAlreadyCancelled = current?.status === 'cancelado'
  }

  const { error } = await sb
    .from('orders')
    .update({ status: newStatus, updated_at: new Date().toISOString() })
    .eq('id', orderId)

  if (error) {
    // Si falla (constraint antigua), intentar con mapeado legacy
    const legacy: Record<string, string> = { hecho: 'en_preparacion', enviado: 'entregado' }
    if (legacy[newStatus]) {
      await sb.from('orders').update({ status: legacy[newStatus], updated_at: new Date().toISOString() }).eq('id', orderId)
    }
  }

  if (newStatus === 'enviado') {
    await generateDeliveryNote(orderId)
  }

  // Al cancelar, devolver al stock de la nave lo que este pedido tenía reservado
  if (newStatus === 'cancelado' && !wasAlreadyCancelled) {
    const { data: items } = await sb.from('order_items').select('product_id, quantity, rectified_quantity').eq('order_id', orderId)
    await Promise.all(
      (items ?? []).map((it: any) =>
        sb.rpc('adjust_nave_stock', { p_product_id: it.product_id, p_delta: Number(it.rectified_quantity ?? it.quantity), p_reason: 'cancelacion_pedido', p_order_id: orderId })
      )
    )
  }

  if (newStatus === 'hecho' || newStatus === 'enviado' || (newStatus === 'cancelado' && !wasAlreadyCancelled)) {
    // Los avisos se hacen después de contestar: no hacen esperar a quien cambia el estado
    const actor = await actorOrgType()
    inBackground(() => notifyOrderStatus(orderId, newStatus, actor))
  }

  revalidatePath('/pedidos')
  revalidatePath('/albaranes')
}

// Restablece un pedido cancelado por error: vuelve a "pendiente" (mismo
// número de pedido, sin crear uno nuevo) y descuenta de nuevo el stock de
// la nave — el inverso exacto de lo que hace la cancelación al devolverlo.
export async function reopenOrder(orderId: string) {
  const supabase = await createClient()
  const sb = supabase as any

  const { data: current } = await sb.from('orders').select('status').eq('id', orderId).single()
  if (current?.status !== 'cancelado') throw new Error('Solo se pueden restablecer pedidos cancelados')

  const { data: items } = await sb.from('order_items').select('product_id, quantity, rectified_quantity').eq('order_id', orderId)

  const { error } = await sb
    .from('orders')
    .update({ status: 'pendiente', updated_at: new Date().toISOString() })
    .eq('id', orderId)
  if (error) throw new Error(error.message)

  await Promise.all(
    (items ?? []).map((it: any) =>
      sb.rpc('adjust_nave_stock', { p_product_id: it.product_id, p_delta: -Number(it.rectified_quantity ?? it.quantity), p_reason: 'reapertura_pedido', p_order_id: orderId })
    )
  )
  checkAndNotifyLowStock((items ?? []).map((it: any) => it.product_id)).catch(() => {})

  revalidatePath('/pedidos')
  revalidatePath('/albaranes')
}

export async function generateDeliveryNote(orderId: string) {
  const supabase = await createClient()
  const sb = supabase as any

  const { data: existing } = await sb.from('delivery_notes').select('id').eq('order_id', orderId).maybeSingle()
  if (existing) return existing.id

  const { data: order } = await sb
    .from('orders')
    .select('*, order_items(*, products(name, price, unit))')
    .eq('id', orderId)
    .single()

  if (!order) return null

  const { data: note, error } = await sb
    .from('delivery_notes')
    .insert({ order_id: orderId, delivered_at: new Date().toISOString() })
    .select()
    .single()

  if (error || !note) return null

  const items = order.order_items.map((item: any) => {
    const deliveredQty = item.rectified_quantity ?? item.quantity
    return {
      delivery_note_id: note.id,
      product_id: item.product_id,
      ordered_quantity: item.quantity,
      delivered_quantity: deliveredQty,
      unit: item.unit,
      unit_price: item.unit_price,
      total_price: deliveredQty * Number(item.unit_price),
      lot_number: item.lot_number || null,
      actual_weight: item.actual_weight ?? null,
    }
  })

  if (items.length > 0) await sb.from('delivery_note_items').insert(items)

  revalidatePath('/albaranes')
  revalidatePath('/pedidos')
  return note.id
}

// La nave rectifica la cantidad de una línea de pedido (ej: el restaurante
// pidió 5 pero solo quedan 3 en stock). Se guarda la cantidad pedida
// original (quantity) y la rectificada (rectified_quantity) por separado,
// para que tanto la nave como el restaurante vean ambas. Si ya existe un
// albarán generado para el pedido, se mantiene sincronizado.
export async function rectifyOrderItem(orderItemId: string, newQuantity: number, note?: string) {
  const supabase = await createClient()
  const sb = supabase as any

  const { data: item, error: readError } = await sb.from('order_items').select('*').eq('id', orderItemId).single()
  if (readError) throw new Error(readError.message)

  const total_price = newQuantity * Number(item.unit_price)
  // Lo que estaba reservado antes de esta rectificación
  const prevReserved = Number(item.rectified_quantity ?? item.quantity)
  // Diferencia a devolver al stock: positivo = vuelve a nave, negativo = sale más
  const stockDelta = prevReserved - newQuantity

  const { error } = await sb.from('order_items')
    .update({ rectified_quantity: newQuantity, total_price, rectification_note: note || null })
    .eq('id', orderItemId)
  if (error) throw new Error(error.message)

  // Antes de tocar el total y el stock: si el albarán falla, no cambia nada
  const hasNote = await syncDeliveryNote(sb, orderItemId, item,
    { delivered_quantity: newQuantity, total_price, note: note || null },
    { rectified_quantity: item.rectified_quantity, total_price: item.total_price, rectification_note: item.rectification_note })

  // Recalculate order total after the item update has committed
  const { data: items } = await sb.from('order_items').select('quantity, rectified_quantity, unit_price').eq('order_id', item.order_id)
  const orderTotal = (items ?? []).reduce(
    (s: number, it: any) => s + Number(it.rectified_quantity ?? it.quantity) * Number(it.unit_price), 0
  )

  // Write order total and adjust stock — in parallel
  await Promise.all([
    sb.from('orders').update({ total_price: orderTotal }).eq('id', item.order_id),
    stockDelta !== 0
      ? sb.rpc('adjust_nave_stock', { p_product_id: item.product_id, p_delta: stockDelta, p_reason: 'rectificacion', p_order_id: item.order_id })
      : Promise.resolve(),
  ])
  if (stockDelta < 0) checkAndNotifyLowStock([item.product_id]).catch(() => {})

  revalidatePath('/pedidos')
  if (hasNote) revalidatePath('/albaranes')
}

// Copia un cambio de la línea del pedido al albarán de entrega, si ya lo hay (solo el de entrega: un pedido con
// devolución tiene además otro). Si falla, devuelve la línea a como estaba y lanza error: así no quedan distintos
// sin que se sepa. Devuelve si había albarán.
// shortcut: no es una transacción; si también falla la vuelta atrás pueden diferir (la pantalla muestra error).
// Una función SQL lo haría de una sola vez.
async function syncDeliveryNote(
  sb: any, orderItemId: string, line: { order_id: string; product_id: string },
  change: Record<string, unknown>, undo: Record<string, unknown>,
): Promise<boolean> {
  const notes = await sb.from('delivery_notes').select('id').eq('order_id', line.order_id).eq('type', 'entrega')
  const noteIds: string[] = (notes.data ?? []).map((n: { id: string }) => n.id)
  const { error } = !notes.error && noteIds.length > 0
    ? await sb.from('delivery_note_items').update(change).in('delivery_note_id', noteIds).eq('product_id', line.product_id)
    : notes
  if (error) {
    await sb.from('order_items').update(undo).eq('id', orderItemId)
    throw new Error('No se pudo actualizar el albarán')
  }
  return noteIds.length > 0
}

// Checklist de preparación: marcar un artículo como listo/cargado.
export async function setItemPrepared(orderItemId: string, prepared: boolean) {
  const supabase = await createClient()
  const sb = supabase as any
  const { error } = await sb.from('order_items').update({ prepared }).eq('id', orderItemId)
  if (error) throw new Error(error.message)
  revalidatePath('/pedidos')
}

// Guarda un dato de la línea en el pedido y, si ya hay albarán de entrega, también en él
async function saveLineField(orderItemId: string, field: 'lot_number' | 'actual_weight', value: string | number | null) {
  const supabase = await createClient()
  const sb = supabase as any

  const { data: item, error: readError } = await sb.from('order_items').select(`order_id, product_id, ${field}`).eq('id', orderItemId).single()
  if (readError) throw new Error(readError.message)
  const { error } = await sb.from('order_items').update({ [field]: value }).eq('id', orderItemId)
  if (error) throw new Error(error.message)

  const hasNote = await syncDeliveryNote(sb, orderItemId, item, { [field]: value }, { [field]: item[field] })

  revalidatePath('/pedidos')
  // Estos datos casi siempre se rellenan antes de generar el albarán, así que la
  // mayoría de las veces no hace falta revalidar /albaranes también.
  if (hasNote) revalidatePath('/albaranes')
}

// Número de lote del producto servido en esa línea de pedido.
export async function setItemLot(orderItemId: string, lotNumber: string) {
  await saveLineField(orderItemId, 'lot_number', lotNumber || null)
}

// Peso real de la línea (productos que se piden por unidad — "3 ud" — pero
// que en realidad pesan distinto cada vez, ej. piezas de carne o pescado).
// La nave anota el peso real al preparar el pedido; se ve junto a la
// cantidad en pedidos y en el albarán, tanto de la nave como del restaurante.
export async function setItemWeight(orderItemId: string, weight: number | null) {
  await saveLineField(orderItemId, 'actual_weight', weight)
}

// Cancela por completo una línea del pedido (rotura de stock, producto en
// mal estado, etc.). El restaurante verá claramente que ese artículo no
// llegará, junto con el motivo si se indica.
export async function cancelOrderItem(orderItemId: string, reason?: string) {
  await rectifyOrderItem(orderItemId, 0, reason || 'Cancelado por la nave')
}

export type ReturnReason = 'reutilizable' | 'no_utilizable'
export type ReturnItemInput = {
  product_id: string
  quantity: number
  unit: string
  unit_price: number
  reason: ReturnReason
  lot_number?: string | null
}

// Devolución de mercancía ya entregada. Genera un albarán de devolución
// (mismo pedido, type='devolucion') visible para nave y restaurante; si el
// motivo es "reutilizable" (error de pedido, no se necesita...) la cantidad
// vuelve a sumar al stock de la nave, si es "no_utilizable" (mal estado,
// rotura...) no se repone. Todo se hace en una función SQL atómica porque
// el restaurante no tiene permiso de escritura directa sobre delivery_notes.
export async function createReturn(orderId: string, items: ReturnItemInput[]) {
  const supabase = await createClient()
  const sb = supabase as any
  const { data, error } = await sb.rpc('create_return', { p_order_id: orderId, p_items: items })
  if (error) throw new Error(error.message)
  inBackground(() => notifyReturnReceived(orderId, items.length))
  revalidatePath('/pedidos')
  revalidatePath('/albaranes')
  return data as string
}

// "Eliminar" un pedido es un borrado suave (deleted_at/deleted_by), no un
// DELETE de verdad: así queda constancia de qué se eliminó y cuándo (visible
// tanto para la nave como para el restaurante), y se puede restaurar si fue
// un error. Si el pedido no estaba ya cancelado, su stock nunca se devolvió
// a la nave — hay que devolverlo aquí, igual que hace una cancelación, o si
// no el stock queda descuadrado (de menos) porque el pedido nunca salió.
export async function deleteOrder(orderId: string) {
  const supabase = await createClient()
  const sb = supabase as any

  const { data: order } = await sb.from('orders').select('status, order_items(product_id, quantity, rectified_quantity)').eq('id', orderId).single()
  if (!order) return

  if (order.status !== 'cancelado') {
    await Promise.all(
      (order.order_items ?? []).map((it: any) => {
        const qty = Number(it.rectified_quantity ?? it.quantity)
        return qty > 0
          ? sb.rpc('adjust_nave_stock', { p_product_id: it.product_id, p_delta: qty, p_reason: 'eliminacion_pedido', p_order_id: orderId })
          : Promise.resolve()
      })
    )
  }

  const { data: { user } } = await supabase.auth.getUser()
  const { error } = await sb.from('orders').update({ deleted_at: new Date().toISOString(), deleted_by: user?.id ?? null }).eq('id', orderId)
  if (error) throw new Error(error.message)

  inBackground(() => notifyOrderStatus(orderId, 'eliminado', 'nave'))

  revalidatePath('/pedidos')
  revalidatePath('/albaranes')
  revalidatePath('/inventario')
}

// Inverso exacto de deleteOrder: saca el pedido de la papelera y, si no
// estaba cancelado, vuelve a descontar el stock que se le devolvió al
// eliminarlo.
export async function restoreOrder(orderId: string) {
  const supabase = await createClient()
  const sb = supabase as any

  const { data: order } = await sb.from('orders').select('status, order_items(product_id, quantity, rectified_quantity)').eq('id', orderId).single()
  if (!order) throw new Error('Pedido no encontrado')

  if (order.status !== 'cancelado') {
    await Promise.all(
      (order.order_items ?? []).map((it: any) => {
        const qty = Number(it.rectified_quantity ?? it.quantity)
        return qty > 0
          ? sb.rpc('adjust_nave_stock', { p_product_id: it.product_id, p_delta: -qty, p_reason: 'restauracion_pedido', p_order_id: orderId })
          : Promise.resolve()
      })
    )
  }

  const { error } = await sb.from('orders').update({ deleted_at: null, deleted_by: null }).eq('id', orderId)
  if (error) throw new Error(error.message)

  inBackground(() => notifyOrderStatus(orderId, 'restaurado', 'nave'))

  revalidatePath('/pedidos')
  revalidatePath('/albaranes')
  revalidatePath('/inventario')
}

// Cuando el repartidor anota las unidades exactas de un cajón, el stock se
// ajusta: se descuenta (o repone) la diferencia respecto al aproximado que
// ya se dedujo al hacer el pedido. Si ya había un valor exacto previo, la
// corrección se calcula desde ese valor, no desde el aproximado.
export async function setItemBoxExactUnits(orderItemId: string, exactUnitsPerBox: number) {
  const supabase = await createClient()
  const sb = supabase as any

  const { data: item, error: readError } = await sb.from('order_items').select('*').eq('id', orderItemId).single()
  if (readError) throw new Error(readError.message)
  if (item.order_mode !== 'cajon') return

  const boxCount   = Number(item.box_count   ?? 1)
  const approxPer  = Number(item.box_approximate_units ?? 0)
  const approxTotal = boxCount * approxPer

  const prevExactPer  = item.box_exact_units != null ? Number(item.box_exact_units) : null
  const prevExactTotal = prevExactPer != null ? boxCount * prevExactPer : approxTotal

  const newExactTotal = boxCount * exactUnitsPerBox
  // delta negativo = deducir más stock; positivo = devolver stock
  const stockDelta = prevExactTotal - newExactTotal

  const newTotalPrice = newExactTotal * Number(item.unit_price)

  const { error } = await sb.from('order_items').update({
    box_exact_units: exactUnitsPerBox,
    rectified_quantity: newExactTotal,
    total_price: newTotalPrice,
  }).eq('id', orderItemId)
  if (error) throw new Error(error.message)

  // Antes de tocar el stock: si el albarán falla, no cambia nada
  const hasNote = await syncDeliveryNote(sb, orderItemId, item,
    { delivered_quantity: newExactTotal, total_price: newTotalPrice },
    { box_exact_units: item.box_exact_units, rectified_quantity: item.rectified_quantity, total_price: item.total_price })

  if (stockDelta !== 0) {
    await sb.rpc('adjust_nave_stock', { p_product_id: item.product_id, p_delta: stockDelta, p_reason: 'rectificacion', p_order_id: item.order_id })
  }
  if (stockDelta < 0) checkAndNotifyLowStock([item.product_id]).catch(() => {})

  revalidatePath('/pedidos')
  if (hasNote) revalidatePath('/albaranes')
}

export async function deleteDeliveryNote(noteId: string) {
  const supabase = await createClient()
  const sb = supabase as any
  await sb.from('delivery_note_items').delete().eq('delivery_note_id', noteId)
  await sb.from('delivery_notes').delete().eq('id', noteId)
  revalidatePath('/albaranes')
}
