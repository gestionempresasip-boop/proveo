import { createClient } from '@/lib/supabase/server'
import { getAuthProfile } from '@/lib/supabase/helpers'
import Link from 'next/link'
import Form from 'next/form'
import { AlbaranesClient } from '@/components/delivery-notes/AlbaranesClient'
import { fetchAll } from '@/lib/fetchAll'
import { unitLabel } from '@/lib/units'

// Por defecto solo los últimos 4 meses (antes se traían todos los albaranes
// de la historia en cada visita); ?todo=1 trae el histórico completo.
const RECENT_DAYS = 120

// Sin tildes ni mayúsculas: «jamon» encuentra «Jamón»
const plain = (s: string) => s.normalize('NFD').replace(/\p{Diacritic}/gu, '').toLowerCase()
// Las listas largas de identificadores no caben en una sola consulta
const chunks = <T,>(list: T[]) => Array.from({ length: Math.ceil(list.length / 100) }, (_, i) => list.slice(i * 100, i * 100 + 100))

// Líneas de albarán cuyo producto contiene todas las palabras buscadas («Agua 1,5 L: 12 unidad»), agrupadas por albarán
async function linesByProduct(sb: any, search: string): Promise<Map<string, string[]>> {
  const words = plain(search).split(/\s+/)
  // Incluye productos eliminados u ocultos: siguen en albaranes antiguos
  const products = await fetchAll<{ id: string; name: string }>((a, b) => sb.from('products').select('id, name').order('id').range(a, b))
  const names = new Map(products.filter(p => words.every(w => plain(p.name).includes(w))).map(p => [p.id, p.name]))
  const found = new Map<string, string[]>()
  for (const ids of chunks([...names.keys()])) {
    const lines = await fetchAll<any>((a, b) => sb.from('delivery_note_items')
      .select('delivery_note_id, product_id, ordered_quantity, delivered_quantity, unit').in('product_id', ids).order('id').range(a, b))
    for (const l of lines) {
      const delivered = Number(l.delivered_quantity)
      const ordered = l.ordered_quantity == null ? delivered : Number(l.ordered_quantity)
      const text = `${names.get(l.product_id)}: ${delivered.toLocaleString('es-ES')} ${unitLabel(l.unit)}${ordered !== delivered ? ` (pedido ${ordered.toLocaleString('es-ES')})` : ''}`
      found.set(l.delivery_note_id, [...(found.get(l.delivery_note_id) ?? []), text])
    }
  }
  return found
}

export default async function AlbaranesPage({ searchParams }: { searchParams: Promise<{ todo?: string; producto?: string }> }) {
  const { todo, producto } = await searchParams
  const product = typeof producto === 'string' ? producto.trim() : ''
  const showAll = todo === '1'
  const supabase = await createClient()
  const profile = await getAuthProfile()
  const isNave = profile.organizations.type === 'nave'
  const sb = supabase as any

  const notesQuery = () => {
    const query = sb
      .from('delivery_notes')
      // Solo las columnas que usa la lista; las líneas del albarán únicamente hacen falta en las devoluciones (su importe sale de ellas)
      .select('id, note_number, delivered_at, type, orders(order_number, total_price, restaurant_id, organizations(name))')
      .order('delivered_at', { ascending: false })
    return !isNave && profile.role !== 'admin' ? query.eq('orders.restaurant_id', profile.organization_id) : query
  }

  const notes: any[] = []
  if (product) {
    // La búsqueda por producto mira todo el histórico
    const matches = await linesByProduct(sb, product)
    for (const ids of chunks([...matches.keys()])) {
      const { data, error } = await notesQuery().in('id', ids)
      if (error) throw new Error(error.message)
      notes.push(...(data ?? []).map((n: any) => ({ ...n, matches: matches.get(n.id) })))
    }
    notes.sort((a, b) => String(b.delivered_at).localeCompare(String(a.delivered_at)))
  } else {
    const query = notesQuery()
    const { data } = await (showAll ? query : query.gte('delivered_at', new Date(Date.now() - RECENT_DAYS * 86400000).toISOString()))
    notes.push(...(data ?? []))
  }

  const validNotes = notes.filter((n: any) => n.orders)
  const returnIds = validNotes.filter((n: any) => n.type === 'devolucion').map((n: any) => n.id)
  if (returnIds.length > 0) {
    const { data: lines } = await sb
      .from('delivery_note_items')
      .select('delivery_note_id, delivered_quantity, unit_price, return_reason')
      .in('delivery_note_id', returnIds)
    const byNote = new Map<string, any[]>()
    for (const l of lines ?? []) (byNote.get(l.delivery_note_id) ?? byNote.set(l.delivery_note_id, []).get(l.delivery_note_id)!).push(l)
    for (const n of validNotes) if (n.type === 'devolucion') n.delivery_note_items = byNote.get(n.id) ?? []
  }

  return (
    <div className="p-4 sm:p-6 max-w-5xl mx-auto space-y-6">
      <div>
        <h1 className="text-2xl font-bold text-black">Albaranes</h1>
        <p className="text-gray-700 mt-1">
          {isNave
            ? 'Albaranes generados al marcar pedidos como enviados'
            : 'Albaranes recibidos de la nave'}
        </p>
      </div>

      <Form action="/albaranes" className="flex gap-2">
        <input
          key={product}
          type="search" name="producto" defaultValue={product} aria-label="Buscar albaranes por producto"
          placeholder="Buscar por producto (ej: agua)…"
          className="flex-1 min-w-0 px-3.5 py-2.5 rounded-xl border border-gray-200 bg-white text-sm focus:outline-none focus:ring-2 focus:ring-[#1E2B28] focus:border-transparent placeholder-gray-600"
        />
        <button type="submit" className="shrink-0 rounded-xl bg-[#1E2B28] text-white text-sm font-semibold px-4 py-2.5 hover:bg-[#141F1C] transition-colors">
          Buscar
        </button>
      </Form>

      {product && (
        <p className="text-sm text-gray-800">
          {validNotes.length > 0
            ? <><strong>{validNotes.length}</strong> {validNotes.length !== 1 ? 'albaranes' : 'albarán'} con «{product}» en todo el histórico</>
            : <>Ningún albarán con «{product}»</>}
          {' · '}<Link href="/albaranes" className="underline font-medium text-[#1E2B28]">Quitar búsqueda</Link>
        </p>
      )}

      {!product && validNotes.length === 0 && (
        <div className="text-center py-6 text-gray-700 text-sm">
          {isNave
            ? 'Se generan automáticamente al marcar un pedido como enviado'
            : 'Aparecerán aquí cuando la nave envíe tus pedidos'}
        </div>
      )}
      {/* La clave reinicia la lista y sus filtros al cambiar de búsqueda */}
      {(!product || validNotes.length > 0) && <AlbaranesClient key={product} notes={validNotes} isNave={isNave} printable={!product} />}

      {!product && (
        <p className="text-center text-xs text-gray-600">
          {showAll ? (
            <Link href="/albaranes" className="underline">Ver solo los últimos 4 meses</Link>
          ) : (
            <>Mostrando los últimos 4 meses · <Link href="/albaranes?todo=1" className="underline font-medium text-[#1E2B28]">Ver todo el histórico</Link></>
          )}
        </p>
      )}
    </div>
  )
}
