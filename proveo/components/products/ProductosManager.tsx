'use client'

import { useState, useTransition, useMemo, useEffect, useCallback, useRef, createContext, useContext } from 'react'
import Link from 'next/link'
import { History, Package, Pencil, Trash2, Eye, EyeOff, Plus, X, Check, ChevronDown, ChevronRight, Sparkles, Tag, Euro, Search, Calculator, Star, ShieldCheck, ArrowUp, Lock, LockOpen } from 'lucide-react'
import {
  setProductVisibility, softDeleteProduct, updateProduct, createProduct,
  createCategory, deleteCategory, updateCategory, seedDefaultCategories,
  mergeCategories, moveProductsToCategory, bulkAdjustPricing,
  approveProductWithoutCost,
} from '@/app/actions/products'
import type { BulkPricingField, BulkPricingMode } from '@/app/actions/products'
import { setFavoriteProduct, setFavoriteProductsBatch } from '@/app/actions/favorites'
import { unlockProducts, lockProducts, setCategoryProtected } from '@/app/actions/productsGate'
import { UNIT_OPTIONS, unitLabel, kgPerUnit } from '@/lib/units'
import { getProductCostHistory, getLastCostChanges, type CostHistoryEntry, type LastCostChange } from '@/app/actions/priceLog'
import { recommendPrices, DEFAULT_ASSUMPTIONS, type PricingAssumptions } from '@/lib/priceRecommendation'
import { Pager, PagerTop, usePaged } from '@/components/ui/Pager'
import { ExportMenu } from '@/components/stats/ExportMenu'
import { exportReportExcel, exportReportPDF, type ReportSection } from '@/lib/reportExport'

// ── Types ────────────────────────────────────────────────────────────────────

type Category = { id: string; name: string; color: string | null; order_index: number | null; is_protected?: boolean }
type Gate = { codeConfigured: boolean; unlocked: boolean; locked: { id: string; name: string; color: string | null; count: number }[] }
type Restaurant = { id: string; name: string }
type Favorite = { organization_id: string; product_id: string }
export type Product = {
  id: string; name: string; description: string | null
  price: number; unit: string
  min_order_quantity: number; order_increment: number
  is_active: boolean; category_id: string | null
  category_ids?: string[]
  image_url?: string | null
  cost_price?: number | null
  iva_rate?: number | null
  margin?: number | null
  pending_review?: boolean
  allows_box_order?: boolean
  box_units?: number | null
  box_label?: 'caja' | 'bolsa' | null
  visibility?: 'todos' | 'restringido' | null
  access_org_ids?: string[]
  internal_notes?: string
  stock?: number | null
  min_stock?: number | null
  notes_enabled?: boolean
  labor_enabled?: boolean
  cost_enabled?: boolean
  pack_enabled?: boolean
  detail_enabled?: boolean
  batch_detail?: TandaDetail | null
  batch_cost?: number | null
  packaging_cost?: number | null
  batch_units?: number | null
  labor_hours?: number | null
  client_prices?: { min: number; max: number; count: number } | null
  product_categories: { name: string } | null
}

const IVA_OPTIONS = [
  { value: 0,  label: '0% — Exento' },
  { value: 2,  label: '2% — IVA reducido especial' },
  { value: 4,  label: '4% — Alimentos básicos' },
  { value: 5,  label: '5% — IVA reducido especial' },
  { value: 7,  label: '7% — IVA reducido especial' },
  { value: 10, label: '10% — Alimentos / hostelería' },
  { value: 21, label: '21% — Alcohol y otros' },
]

// ── Helpers ──────────────────────────────────────────────────────────────────

function catColor(color: string | null) { return color ?? '#6B7280' }

function ColorDot({ color }: { color: string | null }) {
  return <span className="inline-block w-2.5 h-2.5 rounded-full shrink-0" style={{ background: catColor(color) }} />
}

function finalPrice(p: Product) {
  const iva = Number(p.iva_rate) || 0
  return Number(p.price) * (1 + iva)
}

// Categorías a las que pertenece un producto. Un producto puede estar en
// varias (tabla puente product_category_links → category_ids); si por lo que
// sea no llegan, cae en la categoría principal category_id. Así el producto
// aparece en TODAS las categorías en las que se ha clasificado, no solo en una.
function catIdsOf(p: Product): string[] {
  if (p.category_ids && p.category_ids.length > 0) return p.category_ids
  return p.category_id ? [p.category_id] : []
}

// ── Visibilidad: todos / solo algunos restaurantes / oculto ───────────────────

const RestaurantsCtx = createContext<Restaurant[]>([])

function ToggleActiveButton({ product }: { product: Product }) {
  const restaurants = useContext(RestaurantsCtx)
  const [open, setOpen] = useState(false)
  const [active, setActive] = useState(product.is_active)
  const [restricted, setRestricted] = useState(product.visibility === 'restringido')
  const [orgIds, setOrgIds] = useState<string[]>(product.access_org_ids ?? [])
  const [mode, setMode] = useState<'todos' | 'algunos' | 'oculto'>(
    !product.is_active ? 'oculto' : product.visibility === 'restringido' ? 'algunos' : 'todos'
  )
  const [pending, startTransition] = useTransition()
  const [error, setError] = useState<string | null>(null)

  const names = restaurants.filter(r => orgIds.includes(r.id)).map(r => r.name)
  const label = !active ? 'Oculto' : restricted ? (names.length === 1 ? names[0] : `${names.length} restaurantes`) : 'Visible'

  function save() {
    setError(null)
    startTransition(async () => {
      try {
        await setProductVisibility(product.id, mode, orgIds)
        setActive(mode !== 'oculto')
        if (mode === 'algunos') setRestricted(true)
        if (mode === 'todos') { setRestricted(false); setOrgIds([]) }
        setOpen(false)
      } catch (e) {
        setError(e instanceof Error ? e.message : 'No se pudo guardar')
      }
    })
  }

  const tone = !active
    ? 'bg-sky-100 text-sky-800 border-sky-300 hover:bg-sky-200'
    : restricted
      ? 'bg-amber-50 text-amber-800 border-amber-300 hover:bg-amber-100'
      : 'bg-green-50 text-green-700 border-green-200 hover:bg-green-100'

  return (
    <>
      <button onClick={() => setOpen(true)} title="Elegir quién puede ver este producto"
        className={`flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-xs font-semibold transition-colors border ${tone}`}>
        {active ? <Eye className="w-3 h-3" /> : <EyeOff className="w-3 h-3" />}
        <span className="truncate max-w-[9rem]">{label}</span>
      </button>

      {open && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4" onClick={() => !pending && setOpen(false)}>
          <div className="w-full max-w-sm bg-white rounded-2xl shadow-xl p-5 space-y-4" onClick={e => e.stopPropagation()}>
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0">
                <h3 className="font-semibold text-black">¿Quién ve este producto?</h3>
                <p className="text-xs text-gray-600 truncate">{product.name}</p>
              </div>
              <button onClick={() => setOpen(false)} className="text-gray-600 shrink-0"><X className="w-5 h-5" /></button>
            </div>

            <div className="space-y-2">
              {([
                ['todos', 'Todos los restaurantes', 'Visible para todo el grupo'],
                ['algunos', 'Solo algunos restaurantes', 'Eliges cuáles lo ven'],
                ['oculto', 'Oculto', 'No lo ve ningún restaurante'],
              ] as const).map(([val, title, hint]) => (
                <label key={val} className={`flex items-start gap-3 rounded-xl border p-3 cursor-pointer ${mode === val ? 'border-[#1E2B28] bg-[#1E2B28]/5' : 'border-gray-200'}`}>
                  <input type="radio" name={`vis-${product.id}`} checked={mode === val} onChange={() => setMode(val)} className="mt-1 accent-[#1E2B28]" />
                  <span className="text-sm"><span className="font-semibold text-black block">{title}</span><span className="text-xs text-gray-600">{hint}</span></span>
                </label>
              ))}
            </div>

            {mode === 'algunos' && (
              <div className="border border-gray-200 rounded-xl p-2 max-h-48 overflow-y-auto space-y-1">
                {restaurants.length === 0 && <p className="text-xs text-gray-600 px-1">No hay restaurantes</p>}
                {restaurants.map(r => (
                  <label key={r.id} className="flex items-center gap-2 px-2 py-1.5 rounded hover:bg-gray-50 cursor-pointer text-sm">
                    <input type="checkbox" checked={orgIds.includes(r.id)} className="accent-[#1E2B28]"
                      onChange={e => setOrgIds(prev => e.target.checked ? [...prev, r.id] : prev.filter(id => id !== r.id))} />
                    {r.name}
                  </label>
                ))}
              </div>
            )}

            <p className="text-[11px] text-gray-500">Los clientes externos (distribuidores) se asignan en la pestaña Clientes.</p>
            {error && <p className="text-xs text-red-600">{error}</p>}

            <div className="flex gap-2">
              <button onClick={() => setOpen(false)} disabled={pending} className="flex-1 border border-gray-200 rounded-xl py-2 text-sm font-medium text-gray-700">Cancelar</button>
              <button onClick={save} disabled={pending || (mode === 'algunos' && orgIds.length === 0)}
                className="flex-1 bg-[#1E2B28] text-white rounded-xl py-2 text-sm font-semibold disabled:opacity-50">
                {pending ? 'Guardando…' : 'Guardar'}
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  )
}

// ── Delete ────────────────────────────────────────────────────────────────────

function DeleteButton({ product, onDeleted }: { product: Product; onDeleted: () => void }) {
  const [confirming, setConfirming] = useState(false)
  function doDelete() {
    onDeleted()
    softDeleteProduct(product.id)
  }
  if (confirming) {
    return (
      <div className="flex items-center gap-1">
        <span className="text-xs text-gray-700 whitespace-nowrap">¿Eliminar?</span>
        <button onClick={doDelete} className="p-1 rounded text-red-600 hover:bg-red-50"><Check className="w-4 h-4" /></button>
        <button onClick={() => setConfirming(false)} className="p-1 rounded text-gray-600 hover:bg-gray-100"><X className="w-4 h-4" /></button>
      </div>
    )
  }
  return (
    <button onClick={() => setConfirming(true)} title={`Eliminar ${product.name}`}
      className="p-1.5 rounded-lg text-gray-700 hover:text-red-500 hover:bg-red-50 transition-colors">
      <Trash2 className="w-4 h-4" />
    </button>
  )
}

// ── Approve without cost ──────────────────────────────────────────────────────

function ApproveWithoutCostButton({ product, onApproved }: { product: Product; onApproved: () => void }) {
  const [confirming, setConfirming] = useState(false)
  const [pending, startTransition] = useTransition()

  function doApprove() {
    startTransition(async () => {
      await approveProductWithoutCost(product.id)
      onApproved()
    })
  }

  if (confirming) {
    return (
      <div className="flex items-center gap-1">
        <span className="text-xs text-amber-800 whitespace-nowrap">¿Sin coste?</span>
        <button onClick={doApprove} disabled={pending}
          className="p-1 rounded text-amber-700 hover:bg-amber-100 disabled:opacity-50">
          <Check className="w-4 h-4" />
        </button>
        <button onClick={() => setConfirming(false)} className="p-1 rounded text-gray-600 hover:bg-gray-100">
          <X className="w-4 h-4" />
        </button>
      </div>
    )
  }

  return (
    <button
      onClick={() => setConfirming(true)}
      title="Archivar en su categoría sin asignar coste"
      className="flex items-center gap-1 px-2 py-1 rounded-lg text-xs font-medium text-amber-700 bg-amber-50 hover:bg-amber-100 border border-amber-200 transition-colors"
    >
      <ShieldCheck className="w-3.5 h-3.5" />
      Archivar sin coste
    </button>
  )
}

// ── Exportar a Excel / PDF (solo nave: lleva costes y márgenes) ─────────────────────────

const EXPORT_HEADERS = ['Producto', 'Descripción', 'Unidad', 'Stock actual', 'Stock mínimo', 'Coste (€)', 'Coste anterior (€)', 'Var. coste (%)', 'Último cambio de coste', 'Margen (%)', 'Precio sin IVA (€)', 'IVA (%)', 'Precio final (€)', 'Visible', 'Notas internas']

function exportRow(p: Product, last: Record<string, LastCostChange>): (string | number)[] {
  const cost = Number(p.cost_price) || 0
  const ch = last[p.id]
  const prev = ch ? Number(ch.old_cost) || 0 : 0
  const iva = Math.round((Number(p.iva_rate) || 0) * 100)
  const r2 = (n: number) => Math.round(n * 100) / 100
  return [
    p.name, p.description ?? '', unitLabel(p.unit),
    p.stock != null ? Number(p.stock) : '', p.min_stock != null && Number(p.min_stock) > 0 ? Number(p.min_stock) : '',
    cost > 0 ? r2(cost) : '',
    prev > 0 ? Math.round(prev * 1000) / 1000 : '',
    prev > 0 && cost > 0 ? Math.round((cost / prev - 1) * 1000) / 10 : '',
    ch ? new Date(ch.changed_at).toLocaleDateString('es-ES') : '',
    cost > 0 ? r2((Number(p.margin) || 0) * 100) : '',
    r2(Number(p.price) || 0), iva, r2(finalPrice(p)),
    p.is_active ? 'Visible' : 'Oculto', p.internal_notes ?? '',
  ]
}

/** Una sección por categoría (un producto en varias categorías sale en cada una). */
function exportSections(products: Product[], categories: Category[], onlyCategoryId?: string, last: Record<string, LastCostChange> = {}): ReportSection[] {
  const sections: ReportSection[] = []
  const cats = categories.filter(c => !onlyCategoryId || c.id === onlyCategoryId)
  for (const c of cats) {
    const list = products.filter(p => catIdsOf(p).includes(c.id))
    if (list.length > 0) sections.push({ heading: c.name, headers: EXPORT_HEADERS, rows: list.map(p => exportRow(p, last)) })
  }
  if (!onlyCategoryId) {
    const none = products.filter(p => catIdsOf(p).length === 0)
    if (none.length > 0) sections.push({ heading: 'Sin categoría', headers: EXPORT_HEADERS, rows: none.map(p => exportRow(p, last)) })
  }
  return sections
}

function exportFileName(label: string, ext: string) {
  const safe = label.normalize('NFD').replace(/[^a-zA-Z0-9]+/g, '_').replace(/^_+|_+$/g, '').toLowerCase() || 'productos'
  return 'productos_' + safe + '_' + new Date().toISOString().slice(0, 10) + '.' + ext
}

function ProductExportMenu({ products, categories, categoryId, label }: { products: Product[]; categories: Category[]; categoryId?: string; label: string }) {
  // Al exportar se añade el último cambio de coste de cada producto (si aún no existe el registro, esas columnas salen vacías)
  const sections = async () => {
    let last: Record<string, LastCostChange> = {}
    try { last = await getLastCostChanges() } catch { /* sin registro: columnas vacías */ }
    return exportSections(products, categories, categoryId, last)
  }
  return (
    <ExportMenu
      onExcel={async () => exportReportExcel(await sections(), exportFileName(label, 'xlsx'))}
      onPDF={async () => {
        const secs = await sections()
        const count = new Set(secs.flatMap(sec => sec.rows.map(r => String(r[0])))).size
        await exportReportPDF('Productos — ' + label, count + ' productos · generado el ' + new Date().toLocaleDateString('es-ES') + ' · solo para uso interno de la nave', secs, exportFileName(label, 'pdf'))
      }}
    />
  )
}

// ── Pricing calculator (nave/admin only) ──────────────────────────────────────

// Supuestos (€/hora, indirectos, recargos): se recuerdan en este navegador
function loadAssumptions(): PricingAssumptions {
  if (typeof window === 'undefined') return DEFAULT_ASSUMPTIONS
  try { const raw = localStorage.getItem('proveo.pricing.assumptions'); if (raw) return { ...DEFAULT_ASSUMPTIONS, ...JSON.parse(raw) } } catch { /* sin almacenamiento: valores por defecto */ }
  return DEFAULT_ASSUMPTIONS
}

// Qué datos de la tanda se pueden guardar (depende de las columnas que existan en la base de datos)
type TandaColumns = { labor: boolean; cost: boolean; pack: boolean; detail: boolean }
type TandaItem = { name: string; qty: string; unit: 'kg' | 'g' | 'l' | 'ml' | 'ud'; cost: string }
// Envases de distinto tamaño dentro de la misma tanda: n envases que llevan «qty unit» cada uno (y, opcional, lo que cuesta cada envase)
type PackLine = { n: string; qty: string; unit: 'g' | 'kg' | 'ml' | 'l' | 'ud'; cost: string }
type TandaDetail = { items?: TandaItem[]; prodQty?: string; prodUnit?: string; packQty?: string; packUnit?: string; packs?: PackLine[]; envN?: string; envEach?: string }

const toNum = (s: string) => Number(s.replace(',', '.')) || 0
const round4 = (n: number) => Math.round(n * 10000) / 10000

// Coste medio del envase según la lista de tamaños. Null si no hay envases o falta algún precio: un envase
// sin precio no cuenta como gratis (para eso se escribe 0).
function packAverageCost(list: PackLine[]): number | null {
  const used = list.filter(p => toNum(p.n) > 0)
  if (used.length === 0 || used.some(p => p.cost.trim() === '')) return null
  return round4(used.reduce((a, p) => a + toNum(p.n) * toNum(p.cost), 0) / used.reduce((a, p) => a + toNum(p.n), 0))
}

// El tiempo de trabajo se escribe en horas y minutos; en la base de datos se sigue guardando en horas decimales
// (1:30 = 1.5), que es lo que usan los cálculos.
function splitHours(hours: number) {
  const total = Math.round(hours * 60)
  return total > 0 ? { h: String(Math.floor(total / 60)), m: String(total % 60).padStart(2, '0') } : { h: '', m: '' }
}
// Minutos que se quieren decir con lo escrito tras la coma o el punto: dos cifras son minutos (1,30 → 30 min);
// con una sola, de 1 a 4 son decenas (1,3 → 30 min) y de 5 a 9 son décimas de hora (1,5 → media hora = 30 min)
function minutesAfterComma(digits: string) {
  if (digits.length !== 1) return toNum(digits)
  const d = toNum(digits)
  return d < 5 ? d * 10 : d * 6
}
// Total de minutos de las dos casillas. Mientras en la de horas haya «1,5», manda eso y la de minutos no cuenta
function timeMinutes(h: string, m: string) {
  const comma = h.match(/^(\d*),(\d*)$/)
  if (!comma) return toNum(h) * 60 + toNum(m)
  return toNum(comma[1]) * 60 + (comma[2] ? minutesAfterComma(comma[2]) : toNum(m))
}
function timeText(hours: number) {
  const total = Math.round(hours * 60), h = Math.floor(total / 60), m = total % 60
  return [h > 0 ? h + ' h' : '', m > 0 || h === 0 ? m + ' min' : ''].filter(Boolean).join(' ')
}

function PricingCalculator({
  cost_price: initCost = 0,
  margin: initMargin = 0,      // stored as decimal 0–n, e.g. 0.25 = 25%
  iva_rate: initIva = 0.10,    // stored as decimal 0–1, e.g. 0.10 = 10%
  fallbackPrice = 0,
  batch_units: initBatch = null,
  labor_hours: initHours = null,
  batch_cost: initBatchCost = null,
  packaging_cost: initEnvase = null,
  batch_detail: initDetail = null,
  detailEnabled = false,
  laborEnabled = false,
  costEnabled = false,
  packEnabled = false,
  isNew = false,
  clientPrices = null,
  unit = null,
}: {
  cost_price?: number | null
  margin?: number | null
  iva_rate?: number | null
  fallbackPrice?: number
  batch_units?: number | null
  labor_hours?: number | null
  batch_cost?: number | null
  packaging_cost?: number | null
  batch_detail?: TandaDetail | null
  detailEnabled?: boolean
  laborEnabled?: boolean
  costEnabled?: boolean
  packEnabled?: boolean
  isNew?: boolean
  clientPrices?: { min: number; max: number; count: number } | null
  unit?: string | null
}) {
  const [cost, setCost]     = useState(Number(initCost)   || 0)
  // 0 % (exento) es un valor válido: solo si no hay IVA guardado se parte del 10 %
  const [ivaPct, setIvaPct] = useState(Math.round((initIva == null || !Number.isFinite(Number(initIva)) ? 0.10 : Number(initIva)) * 100)) // as %
  // Si no se toca nada, al guardar se conservan exactamente el precio y el margen que ya tenía el producto
  const [touched, setTouched] = useState(false)

  // Tanda: lo que costó entera, cuántas unidades salieron y las horas de trabajo
  const [batchCost, setBatchCost]   = useState(initBatchCost ? String(initBatchCost) : '')
  const [batchUnits, setBatchUnits] = useState(initBatch ? String(initBatch) : '')
  // laborHours solo cambia si se escribe en las casillas: así, sin tocarlas, se guarda exactamente lo que había
  const [laborHours, setLaborHours] = useState(initHours ? String(initHours) : '')
  const [time, setTime] = useState(() => splitHours(Number(initHours) || 0))
  const minutesRef = useRef<HTMLInputElement>(null)
  // Coste del envase por unidad (bolsa, barqueta, cajón…): se suma a la materia prima de la tanda
  const [envaseCost, setEnvaseCost] = useState(initEnvase ? String(initEnvase) : '')
  // O bien: cuántos envases se gastan en TODA la tanda y lo que cuesta cada uno (se reparte entre las unidades que salen)
  const [envN, setEnvN]       = useState(String(initDetail?.envN ?? ''))
  const [envEach, setEnvEach] = useState(String(initDetail?.envEach ?? ''))
  // Producción a granel (kg o l) que luego se envasa en bolsas, barquetas, bandejas…
  const [prodQty, setProdQty]   = useState(String(initDetail?.prodQty ?? ''))
  const [prodUnit, setProdUnit] = useState(String(initDetail?.prodUnit ?? 'kg'))
  const [packQty, setPackQty]   = useState(String(initDetail?.packQty ?? ''))
  const [packUnit, setPackUnit] = useState(String(initDetail?.packUnit ?? 'g'))
  // Ingredientes de la tanda (nombre, cantidad, unidad y coste): sus costes se suman al coste total
  const [items, setItems] = useState<TandaItem[]>(() => (Array.isArray(initDetail?.items) ? (initDetail?.items as TandaItem[]) : []).map(i => ({
    name: String(i?.name ?? ''), qty: String(i?.qty ?? ''), cost: String(i?.cost ?? ''),
    unit: (['kg', 'g', 'l', 'ml', 'ud'] as const).find(u => u === i?.unit) ?? 'kg',
  })))
  const [savedPacks, setPacks] = useState<PackLine[]>(() => (Array.isArray(initDetail?.packs) ? initDetail.packs : []).map(p => ({
    n: String(p?.n ?? ''), qty: String(p?.qty ?? ''), cost: String(p?.cost ?? ''),
    unit: (['g', 'kg', 'ml', 'l', 'ud'] as const).find(u => u === p?.unit) ?? 'g',
  })))
  // Los envases de distinto tamaño solo existen en unidades sin peso fijo (bolsa, caja, ración…). En otra unidad
  // la lista guardada no cuenta en los cálculos (quedaría oculta y bloqueándolos), pero se conserva al guardar.
  const packsAllowed = !!unit && !['kg', 'g', 'l', 'ml'].includes(unit) && kgPerUnit(unit) == null
  const packs = packsAllowed ? savedPacks : []
  // Envase por unidad al que se vuelve cuando a un cálculo le falta un dato: el guardado o el último escrito a mano
  // (vacío si no había ninguno). Así no queda puesto un resultado a medio teclear.
  const [envBefore, setEnvBefore] = useState(initEnvase ? String(initEnvase) : '')
  const [assume, setAssume] = useState<PricingAssumptions>(loadAssumptions)
  const [showAssume, setShowAssume] = useState(false)
  const [openReco, setOpenReco] = useState(false)
  function updateAssume(k: keyof PricingAssumptions, v: number) {
    const next = { ...assume, [k]: v }
    setTouched(true)
    setAssume(next)
    try { localStorage.setItem('proveo.pricing.assumptions', JSON.stringify(next)) } catch { /* ignorar */ }
  }

  // Coste total ÷ unidades + envase = coste por unidad (se puede corregir a mano en su casilla)
  // Producto que ya tiene precio: al tocar tanda, horas o envase el precio NO se mueve (si no, el mismo margen
  // lo subiría solo al crecer el coste). Se queda fijo y lo que cambia es el margen que se ve.
  function freezePrice() {
    if (isNew || source !== 'margin') return
    const p = !touched && fallbackPrice > 0 ? fallbackPrice : priceNoIva
    if (p > 0) { setSource('sin'); setTyped(String(Math.round(p * 10000) / 10000)) }
  }
  // envase: escrito a mano. packEnvase: calculado desde la lista de tamaños.
  function applyBatch(p: { cost?: string; units?: string; envase?: string; packEnvase?: string; envN?: string; envEach?: string }) {
    freezePrice()
    setTouched(true)
    const c = toNum(p.cost ?? batchCost), u = toNum(p.units ?? batchUnits)
    // Cualquiera de los dos deja sin efecto el «envases de toda la tanda»
    const clearBox = p.envase !== undefined || p.packEnvase !== undefined
    const nn = clearBox ? '' : (p.envN ?? envN)
    const ee = clearBox ? '' : (p.envEach ?? envEach)
    let envase = p.envase ?? p.packEnvase
    if (envase === undefined && (nn !== '' || ee !== '')) {
      // Envase por unidad = (envases × lo que cuesta cada uno) ÷ unidades que salen. Solo con los tres datos;
      // si falta alguno se vuelve al de la lista de tamaños o al de antes.
      const average = packAverageCost(packs)
      envase = toNum(nn) > 0 && toNum(ee) > 0 && u > 0
        ? String(round4((toNum(nn) * toNum(ee)) / u))
        : average != null ? String(average) : envBefore
    }
    if (envase !== undefined) setEnvaseCost(envase)
    if (p.envase !== undefined) setEnvBefore(p.envase)
    const e = toNum(envase ?? envaseCost)
    setEnvN(nn); setEnvEach(ee)
    if (p.cost !== undefined) setBatchCost(p.cost)
    if (p.units !== undefined) setBatchUnits(p.units)
    if (c > 0 && u > 0) setCost(Math.round((c / u + e) * 10000) / 10000)
  }
  function setBatch(field: 'cost' | 'units' | 'envase', v: string) {
    applyBatch(field === 'cost' ? { cost: v } : field === 'units' ? { units: v } : { envase: v })
  }
  function setLaborTime(h: string, m: string) {
    freezePrice(); setTouched(true); setTime({ h, m })
    const total = timeMinutes(h, m)
    setLaborHours(total > 0 ? String(round4(total / 60)) : '')
  }
  // En la casilla de horas se puede escribir todo seguido. Con «1:30» o «1h30», lo que va detrás pasa a los minutos.
  // Con coma o punto («1,5», «1,30») se deja terminar de escribir y se reparte en las dos casillas al salir.
  function typeHours(raw: string) {
    const jump = raw.match(/^(\d*)\s*[:hH]\s*(\d*)/)
    if (jump) {
      setLaborTime(jump[1], jump[2] ? jump[2].slice(0, 3) : time.m)
      minutesRef.current?.focus()
      if (!jump[2]) minutesRef.current?.select()
      return
    }
    const comma = raw.match(/^(\d*)\s*[.,]\s*(\d*)/)
    setLaborTime(comma ? `${comma[1]},${comma[2].slice(0, 2)}` : raw.replace(/\D/g, ''), time.m)
  }
  // Al salir de una casilla: 1,5 pasa a 1 : 30, 90 minutos a 1 : 30 y 5 se ve como 05 (el tiempo no cambia)
  // Se parte del valor más reciente: al saltar de casilla, esta salida ocurre antes de que la pantalla se actualice.
  function tidyTime() {
    setTime(t => (t.m !== '' || t.h.includes(',') ? splitHours(timeMinutes(t.h, t.m) / 60) : t))
  }
  const perUnitFromBatch = toNum(batchCost) > 0 && toNum(batchUnits) > 0 ? toNum(batchCost) / toNum(batchUnits) : null
  const envTotal = toNum(envN) * toNum(envEach)

  const rec = useMemo(
    () => recommendPrices({ materia: cost, batchUnits: toNum(batchUnits), laborHours: toNum(laborHours) }, assume),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [cost, batchUnits, laborHours, assume],
  )
  // Con mano de obra el margen se calcula sobre el coste completo (materia + mano de obra + indirectos);
  // sin ella, sobre el coste de siempre.
  const withLabor = cost > 0 && !!rec?.hasLabor
  const base = withLabor && rec ? rec.fullCost : cost
  const baseLabel = withLabor ? 'coste completo' : 'coste'

  // La tanda se cuenta en la misma unidad en la que se vende y se pone el coste
  const unitName = unit ? unitLabel(unit) : null
  const packKg = unit ? kgPerUnit(unit) : null
  const eur = (n: number) => (n < 1 ? n.toFixed(3) : n.toFixed(2)).replace('.', ',')

  // Se produce a granel (kg o l) y luego se envasa: salen  total producido ÷ contenido de cada envase
  const FACTOR: Record<string, number> = { kg: 1, g: 0.001, l: 1, ml: 0.001, ud: 1 }
  const familyOf = (u: string) => (u === 'kg' || u === 'g' ? 'peso' : u === 'ud' ? 'ud' : 'volumen')
  const sumFamily = (list: TandaItem[], fam: string) => list.reduce((a, i) => (familyOf(i.unit) === fam ? a + toNum(i.qty) * FACTOR[i.unit] : a), 0)
  const showPack = !!unit && !['kg', 'g', 'l', 'ml'].includes(unit)
  const prodBase = toNum(prodQty) * FACTOR[prodUnit]
  const packBase = packKg != null ? packKg : toNum(packQty) * FACTOR[packUnit]
  const packFamily = packKg != null ? 'peso' : familyOf(packUnit)
  const packMismatch = packs.length === 0 && prodBase > 0 && packBase > 0 && familyOf(prodUnit) !== packFamily
  // Envases de distinto tamaño: las unidades que salen son la suma de envases de cada tamaño
  const packsCount = packs.reduce((a, p) => a + toNum(p.n), 0)
  const packsMismatch = packs.some(p => toNum(p.qty) > 0 && familyOf(p.unit) !== familyOf(prodUnit))
  const packedBase = packs.reduce((a, p) => (familyOf(p.unit) === familyOf(prodUnit) ? a + toNum(p.n) * toNum(p.qty) * FACTOR[p.unit] : a), 0)
  const packedDiff = prodBase > 0 && packedBase > 0 ? Math.round(((prodBase - packedBase) / FACTOR[prodUnit]) * 1000) / 1000 : null
  const packsEnvase = packAverageCost(packs)
  const packsMissingCost = packsEnvase == null && packsCount > 0 && packs.some(p => p.cost.trim() !== '')
  function updatePacks(next: PackLine[]) {
    setPacks(next)
    const count = next.reduce((a, p) => a + toNum(p.n), 0)
    const patch: { units?: string; packEnvase?: string } = {}
    if (count > 0) patch.units = String(Math.round(count * 100) / 100)
    // Ya no quedan tamaños en la lista: las unidades vuelven a salir de total ÷ contenido, si se puede
    else if (packsCount > 0 && next.length === 0 && prodBase > 0 && packBase > 0 && familyOf(prodUnit) === packFamily) {
      patch.units = String(Math.round((prodBase / packBase) * 100) / 100)
    }
    const average = packAverageCost(next)
    if (average != null) patch.packEnvase = String(average)
    // Se ha quitado un precio que estaba calculando el envase: se vuelve al de antes
    else if (packsEnvase != null && toNum(envaseCost) === packsEnvase) patch.packEnvase = envBefore
    if (patch.units !== undefined || patch.packEnvase !== undefined) applyBatch(patch)
  }
  // Cualquier cambio en ingredientes / total producido / contenido del envase: recalcula coste total y unidades
  function updateTanda(o: { items?: TandaItem[]; q?: string; u?: string; pq?: string; pu?: string }) {
    const its = o.items ?? items, u = o.u ?? prodUnit, pq = o.pq ?? packQty, pu = o.pu ?? packUnit
    let q = o.q ?? prodQty
    // El total producido sale de la lista de ingredientes (los de la misma familia: peso, volumen o unidades)
    if (o.items || o.u) { const s = sumFamily(its, familyOf(u)); if (s > 0) q = String(Math.round(s * 1000) / 1000) }
    setItems(its); setProdQty(q); setProdUnit(u); setPackQty(pq); setPackUnit(pu)
    const patch: { cost?: string; units?: string } = {}
    if (o.items) { const cs = its.reduce((a, i) => a + toNum(i.cost), 0); if (cs > 0) patch.cost = String(Math.round(cs * 100) / 100) }
    if (showPack) {
      // Con envases de distinto tamaño las unidades salen de la lista de envases, no de dividir
      if (packs.length === 0) {
        const b = toNum(q) * FACTOR[u]
        const pb = packKg != null ? packKg : toNum(pq) * FACTOR[pu]
        const pf = packKg != null ? 'peso' : familyOf(pu)
        if (b > 0 && pb > 0 && pf === familyOf(u)) patch.units = String(Math.round((b / pb) * 100) / 100)
      }
    } else if (unit && FACTOR[unit] != null && o.items) {
      // Producto que se vende a granel (kg, g, l, ml): lo que sale es el total de los ingredientes en esa unidad
      const s = sumFamily(its, familyOf(unit)); if (s > 0) patch.units = String(Math.round((s / FACTOR[unit]) * 1000) / 1000)
    }
    if (patch.cost !== undefined || patch.units !== undefined) applyBatch(patch)
  }
  const setProd = (next: { q?: string; u?: string; pq?: string; pu?: string }) => updateTanda(next)
  const itemsCost = items.reduce((a, i) => a + toNum(i.cost), 0)
  const costPerBulk = toNum(batchCost) > 0 && prodBase > 0 ? toNum(batchCost) / prodBase : null

  // Se puede partir del margen, del precio sin IVA o del precio final (con IVA): lo último que
  // escribas manda y los otros dos se calculan solos. «typed» es el texto del campo que mandas.
  type Source = 'margin' | 'sin' | 'con'
  const startsFromCost = (Number(initCost) || 0) > 0
  const [source, setSource] = useState<Source>(startsFromCost ? 'margin' : 'sin')
  const [typed, setTyped] = useState<string>(() => {
    if (!startsFromCost) return fallbackPrice ? String(fallbackPrice) : ''
    // Producto con mano de obra: el margen que se ve es sobre el coste completo, sacado del precio guardado
    const full = recommendPrices({ materia: Number(initCost) || 0, batchUnits: Number(initBatch) || 0, laborHours: Number(initHours) || 0 }, assume)
    if (full?.hasLabor && fallbackPrice > 0) return String(Math.round((fallbackPrice / full.fullCost - 1) * 10000) / 100)
    return String(Math.round((Number(initMargin) || 0) * 10000) / 100)
  })
  const num = (Number(typed.replace(',', '.')) || 0)

  const priceNoIva =
    source === 'margin' ? (base > 0 ? base * (1 + num / 100) : (fallbackPrice || 0))
    : source === 'sin'  ? num
    : num / (1 + ivaPct / 100)
  const priceConIva = source === 'con' ? num : priceNoIva * (1 + ivaPct / 100)
  const margin = source === 'margin' ? num : (base > 0 && priceNoIva > 0 ? (priceNoIva / base - 1) * 100 : 0)

  // Lo que se guarda: el margen de la base de datos sigue siendo sobre el coste de materia (lo usan Informes, Precios en masa…)
  const storedMargin = cost > 0 && priceNoIva > 0 ? Math.min(9.9999, Math.max(0, priceNoIva / cost - 1)) : 0
  const keep = !touched && !isNew && startsFromCost

  const fmt = (n: number, d: number) => (n ? String(Math.round(n * 10 ** d) / 10 ** d) : '')
  const shown = (s: Source, computed: string) => (source === s ? typed : computed)
  const edit = (s: Source) => (e: React.ChangeEvent<HTMLInputElement>) => { setTouched(true); setSource(s); setTyped(e.target.value) }
  const field = 'w-full border border-amber-200 bg-white rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-amber-400'
  const small = 'w-full border border-amber-200 bg-white rounded-lg px-2.5 py-1.5 text-sm focus:outline-none focus:ring-2 focus:ring-amber-400'

  return (
    <div className="bg-amber-50 border border-amber-200 rounded-xl p-4 space-y-3">
      <div className="flex items-center gap-2 mb-1">
        <Euro className="w-3.5 h-3.5 text-amber-600" />
        <span className="text-xs font-semibold text-amber-800 uppercase tracking-wide">
          Precios — solo visible en la nave
        </span>
      </div>

      {/* Hidden inputs for the form */}
      <input type="hidden" name="cost_price"     value={keep ? (Number(initCost) || 0) : cost} />
      <input type="hidden" name="margin"          value={keep ? (Number(initMargin) || 0).toFixed(6) : storedMargin.toFixed(6)} />
      <input type="hidden" name="iva_rate"        value={(ivaPct / 100).toFixed(6)} />
      {/* price_override drives the final price saved to DB */}
      <input type="hidden" name="price_override"  value={keep ? (fallbackPrice > 0 ? String(fallbackPrice) : '') : (priceNoIva > 0 ? priceNoIva.toFixed(6) : '')} />
      {laborEnabled && <input type="hidden" name="batch_units" value={batchUnits} />}
      {laborEnabled && <input type="hidden" name="labor_hours" value={laborHours} />}
      {laborEnabled && costEnabled && <input type="hidden" name="batch_cost" value={batchCost} />}
      {laborEnabled && costEnabled && packEnabled && <input type="hidden" name="packaging_cost" value={envaseCost} />}
      {laborEnabled && costEnabled && packEnabled && detailEnabled && (
        <input type="hidden" name="batch_detail"
          value={items.length === 0 && !prodQty && !packQty && savedPacks.length === 0 && !envN && !envEach ? '' : JSON.stringify({ items, prodQty, prodUnit, packQty, packUnit, packs: savedPacks, envN, envEach })} />
      )}

      {/* Tanda de producción */}
      <div className="bg-white rounded-lg p-3 border border-amber-200 space-y-2.5">
        <p className="text-[11px] font-semibold text-gray-700 uppercase tracking-wide">Tanda de producción</p>

        <div className="space-y-1.5">
          <p className="text-[11px] font-semibold text-gray-700">Ingredientes <span className="font-normal text-gray-500">(opcional: sus costes se suman solos al coste de la tanda)</span></p>
          {items.map((it, i) => {
            const setItem = (patch: Partial<TandaItem>) => updateTanda({ items: items.map((x, j) => (j === i ? { ...x, ...patch } : x)) })
            return (
              <div key={i} className="grid grid-cols-[minmax(0,1fr)_4.2rem_3.6rem_4.8rem_1.5rem] gap-1.5 items-center">
                <input type="text" value={it.name} onChange={e => setItem({ name: e.target.value })} placeholder="Ingrediente" aria-label="Ingrediente" className={small} />
                <input type="text" inputMode="decimal" value={it.qty} onChange={e => setItem({ qty: e.target.value })} placeholder="Cant." aria-label="Cantidad" className={small} />
                <select value={it.unit} onChange={e => setItem({ unit: e.target.value as TandaItem['unit'] })} aria-label="Unidad"
                  className="border border-amber-200 bg-white rounded-lg px-1 py-1.5 text-sm w-full">
                  <option value="kg">kg</option><option value="g">g</option><option value="l">l</option><option value="ml">ml</option><option value="ud">ud</option>
                </select>
                <input type="text" inputMode="decimal" value={it.cost} onChange={e => setItem({ cost: e.target.value })} placeholder="€" aria-label="Coste en euros" className={small} />
                <button type="button" onClick={() => updateTanda({ items: items.filter((_, j) => j !== i) })} aria-label="Quitar ingrediente"
                  className="text-gray-500 hover:text-red-600 text-lg leading-none">×</button>
              </div>
            )
          })}
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <button type="button" onClick={() => updateTanda({ items: [...items, { name: '', qty: '', unit: 'kg', cost: '' }] })}
              className="text-[12px] font-semibold text-amber-800 hover:underline">+ Añadir ingrediente</button>
            {items.length > 0 && (
              <span className="text-[11px] text-gray-600 tabular-nums">
                Suma: <b className="text-black">{eur(itemsCost)} €</b>
                {sumFamily(items, 'peso') > 0 && <> · {Math.round(sumFamily(items, 'peso') * 1000) / 1000} kg</>}
                {sumFamily(items, 'volumen') > 0 && <> · {Math.round(sumFamily(items, 'volumen') * 1000) / 1000} l</>}
                {sumFamily(items, 'ud') > 0 && <> · {sumFamily(items, 'ud')} ud</>}
              </span>
            )}
          </div>
          {items.length > 0 && !detailEnabled && !isNew && (
            <p className="text-[11px] text-gray-600">Los ingredientes aún no se guardan: falta ejecutar el SQL de ingredientes en Supabase (el coste total sí).</p>
          )}
        </div>

        <div className="grid grid-cols-2 gap-2">
          <div>
            <label className="text-[11px] text-gray-700 font-medium block mb-0.5">Coste total de la tanda (€)</label>
            <input type="text" inputMode="decimal" value={batchCost} onChange={e => setBatch('cost', e.target.value)}
              placeholder="Ej: 85,50" className={small} />
          </div>
          <div>
            <label className="text-[11px] text-gray-700 font-medium block mb-0.5">
              {unitName ? <>Cuántas «{unitName}» salen</> : 'Unidades que salen'}
            </label>
            <input type="text" inputMode="decimal" value={batchUnits} onChange={e => setBatch('units', e.target.value)}
              placeholder="Ej: 153" className={small} />
          </div>
          <div>
            <label className="text-[11px] text-gray-700 font-medium block mb-0.5">Tiempo de trabajo (horas : minutos)</label>
            <div className="flex items-center gap-1.5">
              <input type="text" inputMode="decimal" value={time.h} onChange={e => typeHours(e.target.value)} onFocus={e => e.target.select()} onBlur={tidyTime}
                placeholder="h" aria-label="Horas de trabajo" className={`${small} min-w-0 text-center`} />
              <span className="text-sm font-semibold text-gray-700">:</span>
              <input ref={minutesRef} type="text" inputMode="numeric" value={time.m} onFocus={e => e.target.select()} onBlur={tidyTime}
                onChange={e => setLaborTime(time.h, e.target.value.replace(/\D/g, '').slice(0, 3))}
                placeholder="min" aria-label="Minutos de trabajo" className={`${small} min-w-0 text-center`} />
            </div>
          </div>
          <div>
            <label className="text-[11px] text-gray-700 font-medium block mb-0.5">Coste del envase (€ por unidad)</label>
            {packEnabled || isNew ? (
              <input type="text" inputMode="decimal" value={envaseCost} onChange={e => setBatch('envase', e.target.value)}
                placeholder="Ej: 0,15 (bolsa, barqueta…)" className={small} />
            ) : (
              <p className="text-[11px] text-gray-600 py-1.5">Aún no se guarda: falta ejecutar el SQL del coste de envase en Supabase.</p>
            )}
          </div>
        </div>
        <p className="text-[11px] text-gray-600 tabular-nums">
          {perUnitFromBatch != null
            ? <>Materia prima <b className="text-black">{eur(perUnitFromBatch)} €</b>{toNum(envaseCost) > 0 && <> + envase <b className="text-black">{eur(toNum(envaseCost))} €</b></>} = <b className="text-black">{eur(perUnitFromBatch + toNum(envaseCost))} € por unidad</b></>
            : 'Total ÷ unidades + envase = coste por unidad (rellena el coste y las unidades de la tanda)'}
          {perUnitFromBatch != null && toNum(envaseCost) > 0 && <> · tanda completa con envase: <b className="text-black">{eur(toNum(batchCost) + toNum(envaseCost) * toNum(batchUnits))} €</b></>}
        </p>
        {(packEnabled || isNew) && (
          <div className="rounded-lg bg-amber-50/70 border border-amber-100 p-2.5 space-y-1.5">
            <p className="text-[11px] font-semibold text-gray-700">
              ¿Cuántos envases gastas en toda la tanda? <span className="font-normal text-gray-500">(opcional: su coste se reparte entre {unitName ? <>las «{unitName}»</> : 'las unidades'} que salen)</span>
            </p>
            <div className="grid grid-cols-[4.4rem_1rem_minmax(0,1fr)] gap-1.5 items-center">
              <input type="text" inputMode="decimal" value={envN} onChange={e => applyBatch({ envN: e.target.value })}
                placeholder="Ej: 13" aria-label="Envases usados en la tanda" className={small} />
              <span className="text-sm text-gray-600 text-center">×</span>
              <input type="text" inputMode="decimal" value={envEach} onChange={e => applyBatch({ envEach: e.target.value })}
                placeholder="€ cada envase (Ej: 0,15)" aria-label="Coste de cada envase" className={small} />
            </div>
            {envTotal > 0 && (
              <p className="text-[11px] text-gray-700 tabular-nums">
                {envN} × {eur(toNum(envEach))} € = <b className="text-black">{eur(envTotal)} €</b>
                {toNum(batchUnits) > 0
                  ? <> ÷ {toNum(batchUnits)} {unitName ?? 'unidades'} = <b className="text-black">{eur(envTotal / toNum(batchUnits))} € de envase por {unitName ?? 'unidad'}</b></>
                  : <> (pon cuántas «{unitName ?? 'unidades'}» salen para repartirlo)</>}
              </p>
            )}
          </div>
        )}
        {showPack && (
          <div className="rounded-lg bg-amber-50/70 border border-amber-100 p-2.5 space-y-2">
            <p className="text-[11px] font-semibold text-gray-700">¿Se produce a granel y luego se envasa en «{unitName}»?</p>
            <div className="grid grid-cols-2 gap-2">
              <div>
                <label className="text-[11px] text-gray-700 font-medium block mb-0.5">Total producido</label>
                <div className="flex gap-1.5">
                  <input type="text" inputMode="decimal" value={prodQty} onChange={e => setProd({ q: e.target.value })}
                    placeholder="Ej: 30" aria-label="Total producido" className={small} />
                  <select value={prodUnit} onChange={e => setProd({ u: e.target.value })} aria-label="Unidad producida"
                    className="border border-amber-200 bg-white rounded-lg px-1.5 py-1.5 text-sm">
                    <option value="kg">kg</option><option value="l">l</option><option value="ud">ud</option>
                  </select>
                </div>
              </div>
              <div>
                {packKg != null ? (
                  <>
                    <label className="text-[11px] text-gray-700 font-medium block mb-0.5">Contenido de cada «{unitName}»</label>
                    <p className="text-sm text-black py-1.5">{packKg} kg (ya lo sabe)</p>
                  </>
                ) : packs.length > 0 ? (
                  <>
                    <label className="text-[11px] text-gray-700 font-medium block mb-0.5">Cada «{unitName}» lleva</label>
                    <p className="text-[11px] text-gray-600 py-1.5">Distinto en cada tamaño (lo pones abajo)</p>
                  </>
                ) : (
                  <>
                    <label className="text-[11px] text-gray-700 font-medium block mb-0.5">Cada «{unitName}» lleva</label>
                    <div className="flex gap-1.5">
                      <input type="text" inputMode="decimal" value={packQty} onChange={e => setProd({ pq: e.target.value })}
                        placeholder="Ej: 430" aria-label="Contenido de cada envase" className={small} />
                      <select value={packUnit} onChange={e => setProd({ pu: e.target.value })} aria-label="Unidad del envase"
                        className="border border-amber-200 bg-white rounded-lg px-1.5 py-1.5 text-sm">
                        <option value="g">g</option><option value="kg">kg</option><option value="ml">ml</option><option value="l">l</option><option value="ud">ud</option>
                      </select>
                    </div>
                  </>
                )}
              </div>
            </div>
            {packKg == null && (
              <div className="space-y-1.5">
                {packs.length > 0 && (
                  <>
                    <p className="text-[11px] font-semibold text-gray-700">Cuántos envases hay de cada tamaño <span className="font-normal text-gray-500">(el coste del envase es opcional; si lo pones, ponlo en todos)</span></p>
                    {packs.map((p, i) => {
                      const setPack = (patch: Partial<PackLine>) => updatePacks(packs.map((x, j) => (j === i ? { ...x, ...patch } : x)))
                      return (
                        <div key={i} className="grid grid-cols-[3.2rem_minmax(0,1fr)_3.6rem_4.4rem_1.5rem] gap-1.5 items-center">
                          <input type="text" inputMode="decimal" value={p.n} onChange={e => setPack({ n: e.target.value })} placeholder="Nº" aria-label="Número de envases" className={small} />
                          <input type="text" inputMode="decimal" value={p.qty} onChange={e => setPack({ qty: e.target.value })} placeholder="Cada uno lleva" aria-label="Contenido de cada envase" className={small} />
                          <select value={p.unit} onChange={e => setPack({ unit: e.target.value as PackLine['unit'] })} aria-label="Unidad del envase"
                            className="border border-amber-200 bg-white rounded-lg px-1 py-1.5 text-sm w-full">
                            <option value="g">g</option><option value="kg">kg</option><option value="ml">ml</option><option value="l">l</option><option value="ud">ud</option>
                          </select>
                          <input type="text" inputMode="decimal" value={p.cost} onChange={e => setPack({ cost: e.target.value })} placeholder="€ envase" aria-label="Coste de cada envase" className={small} />
                          <button type="button" onClick={() => updatePacks(packs.filter((_, j) => j !== i))} aria-label="Quitar tamaño"
                            className="text-gray-500 hover:text-red-600 text-lg leading-none">×</button>
                        </div>
                      )
                    })}
                    {packsMismatch
                      ? <p className="text-[11px] text-red-600 font-semibold">Usa la misma clase que el total producido: peso (kg/g), volumen (l/ml) o unidades (ud).</p>
                      : (
                        <p className="text-[11px] text-gray-700 tabular-nums">
                          <b className="text-black">{Math.round(packsCount * 100) / 100} «{unitName}»</b> en total
                          {packedDiff != null && (Math.abs(packedDiff) < 0.001
                            ? <> · envasado = total producido ✓</>
                            : <> · envasado {Math.round((packedBase / FACTOR[prodUnit]) * 1000) / 1000} de {prodQty} {prodUnit} ({packedDiff > 0 ? 'sobran' : 'te pasas de'} {Math.abs(packedDiff)} {prodUnit})</>)}
                          {packsEnvase != null && <> · envase medio: <b className="text-black">{eur(packsEnvase)} €</b></>}
                        </p>
                      )}
                    {packsMissingCost && <p className="text-[11px] text-red-600 font-semibold">Falta el precio del envase en algún tamaño (si no cuesta nada, escribe 0). Hasta entonces no se calcula con estos precios.</p>}
                    <p className="text-[11px] text-gray-500">El coste por unidad es la media de todos los tamaños. Si cada tamaño se vende a un precio distinto, créalo como producto aparte.</p>
                  </>
                )}
                <button type="button" onClick={() => updatePacks([...packs, { n: '', qty: '', unit: 'g', cost: '' }])}
                  className="text-[12px] font-semibold text-amber-800 hover:underline">
                  {packs.length === 0 ? '+ Los envases no son todos iguales (distinto tamaño)' : '+ Añadir otro tamaño'}
                </button>
              </div>
            )}
            {packMismatch && <p className="text-[11px] text-red-600 font-semibold">Usa lo mismo en los dos lados: peso (kg/g), volumen (l/ml) o unidades (ud).</p>}
            {packs.length === 0 && !packMismatch && prodBase > 0 && packBase > 0 && toNum(batchUnits) > 0 && (
              <p className="text-[11px] text-gray-700 tabular-nums">
                {prodQty} {prodUnit} ÷ {packKg != null ? packKg + ' kg' : packQty + ' ' + packUnit} = <b className="text-black">{toNum(batchUnits)} «{unitName}»</b>
                {costPerBulk != null && <> · coste a granel: <b className="text-black">{eur(costPerBulk)} €/{familyOf(prodUnit) === 'peso' ? 'kg' : familyOf(prodUnit) === 'ud' ? 'ud' : 'l'}</b></>}
              </p>
            )}
            <p className="text-[11px] text-gray-500">Si hay ingredientes, el total producido sale de ellos (kg, l o unidades, el que elijas). Rellena lo que lleva cada envase y «Cuántas salen» se calcula solo; también puedes escribirlo tú.</p>
          </div>
        )}
        <p className="text-[11px] text-gray-500">
          Las horas son la suma de todas las personas (2 personas × 2 horas = 4 horas). La tanda se cuenta en {unitName ? <>«{unitName}»</> : 'la unidad en la que se vende'}.{' '}
          {laborEnabled
            ? (costEnabled || isNew ? 'Se guardan con el producto.' : 'El coste total de la tanda aún no se guarda: falta ejecutar el SQL del coste de tanda en Supabase (el coste por unidad sí).')
            : isNew ? 'Se guardan al editar el producto.' : 'Aún no se guardan: falta ejecutar el SQL de tanda y horas en Supabase.'}
        </p>
      </div>

      <p className="text-xs text-amber-900">Escribe el <b>margen</b>, el <b>precio sin IVA</b> o el <b>precio final</b>: lo demás se calcula solo.</p>

      <div className="grid grid-cols-2 gap-3">
        <div>
          <label className="text-xs text-gray-700 font-medium block mb-1">Precio de coste por unidad (€)</label>
          <input
            type="number" step="0.0001" min="0"
            value={cost || ''}
            onChange={e => { setTouched(true); setCost(Number(e.target.value) || 0) }}
            placeholder="0.0000"
            className={field}
          />
        </div>
        <div>
          <label className="text-xs text-gray-700 font-medium block mb-1">Margen sobre el {baseLabel} (%)</label>
          <input
            type="number" step="0.01" min="-99" max="5000" inputMode="decimal"
            value={shown('margin', base > 0 && priceNoIva > 0 ? fmt(margin, 2) : '')}
            onChange={edit('margin')}
            placeholder={base > 0 ? '0' : '—'}
            disabled={base <= 0}
            title={base <= 0 ? 'Pon primero el coste para calcular el margen' : undefined}
            className={field + (base <= 0 ? ' opacity-60' : '')}
          />
        </div>
        <div>
          <label className="text-xs text-gray-700 font-medium block mb-1">Precio sin IVA (€)</label>
          <input
            type="number" step="0.0001" min="0" inputMode="decimal"
            value={shown('sin', fmt(priceNoIva, 4))}
            onChange={edit('sin')}
            placeholder="0.0000"
            className={field}
          />
        </div>
        <div>
          <label className="text-xs text-gray-700 font-medium block mb-1">Precio final con IVA (€)</label>
          <input
            type="number" step="0.01" min="0" inputMode="decimal"
            value={shown('con', fmt(priceConIva, 2))}
            onChange={edit('con')}
            placeholder="0.00"
            className={field + ' font-semibold'}
          />
        </div>
      </div>

      {withLabor && rec && (
        <p className="text-[11px] text-gray-700 tabular-nums bg-white/70 rounded px-2 py-1.5 border border-amber-100">
          Coste completo por unidad <b className="text-black">{eur(rec.fullCost)} €</b> = materia prima {eur(rec.materia)} + mano de obra {eur(rec.labor)} ({timeText(toNum(laborHours))} × {assume.laborRate} €/h) + indirectos {eur(rec.indirect)} ({assume.indirectPct} %). El margen se calcula sobre este coste.
        </p>
      )}
      {cost > 0 && !withLabor && (
        <p className="text-[11px] text-amber-800 bg-white/70 rounded px-2 py-1.5 border border-amber-100">
          Sin mano de obra: el margen se calcula solo sobre el coste de materia prima. Rellena la tanda y las horas para que cuente también la mano de obra y los indirectos.
        </p>
      )}

      <div>
        <label className="text-xs text-gray-700 font-medium block mb-1">IVA aplicable</label>
        <select
          value={ivaPct}
          onChange={e => setIvaPct(Number(e.target.value))}
          className="w-full border border-amber-300 bg-amber-50 text-black rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-amber-400"
        >
          {IVA_OPTIONS.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
        </select>
      </div>

      {/* Resumen: el precio final y el margen ya están en las casillas de arriba */}
      {base > 0 && priceNoIva > 0 && (
        <p className="text-xs text-gray-600">
          Este es el precio que verán los restaurantes.
          {margin < 0 && <span className="text-red-600 font-semibold"> Está por debajo del {baseLabel}.</span>}
        </p>
      )}

      {/* Precio recomendado por tipo de cliente */}
      <div className="bg-white rounded-lg p-3 border border-amber-200 space-y-2.5">
        <button type="button" onClick={() => setOpenReco(v => !v)} aria-expanded={openReco}
          className="w-full flex items-center gap-1.5 text-left">
          <Sparkles className="w-3.5 h-3.5 text-amber-600" />
          <span className="text-xs font-semibold text-amber-800 uppercase tracking-wide">Precio Nina sin IVA</span>
          {!openReco && rec && (
            <span className="ml-auto text-xs text-gray-600 tabular-nums">Grupo <b className="text-black">{eur(rec.tiers.grupo.price)} €</b></span>
          )}
          <ChevronDown className={'w-4 h-4 text-amber-700 transition-transform ' + (openReco ? 'rotate-180' : 'ml-auto') + (!openReco && rec ? ' !ml-1' : '')} />
        </button>
        {openReco && (<>

        {!rec ? (
          <p className="text-xs text-gray-600">Pon el precio de coste (materia prima) para ver el precio recomendado.</p>
        ) : (
          <>
            <p className="text-[11px] text-gray-600 tabular-nums">
              Recomendado con los recargos de «supuestos» sobre el coste completo <b className="text-black">{eur(rec.fullCost)} €</b> = materia prima {eur(rec.materia)} + mano de obra {eur(rec.labor)} + indirectos {eur(rec.indirect)}
            </p>
            {!rec.hasLabor && (
              <p className="text-[11px] text-amber-800 bg-amber-50 rounded px-2 py-1">Sin mano de obra todavía: rellena el coste y las unidades de la tanda y las horas para afinar el precio.</p>
            )}

            <div className="divide-y divide-amber-100 border border-amber-100 rounded-lg">
              {([
                ['directo', 'Cliente directo', null],
                ['grupo', 'Restaurantes del grupo', priceNoIva > 0 ? priceNoIva : null],
                ['distribuidor', 'Distribuidores (pestaña Clientes)', clientPrices && clientPrices.count > 0 ? clientPrices.min : null],
              ] as const).map(([key, label, today]) => {
                const t = rec.tiers[key]
                const below = today != null && today < t.price * 0.995
                return (
                  <div key={key} className="px-2.5 py-2 flex items-center justify-between gap-2">
                    <div className="min-w-0">
                      <p className="text-sm font-medium text-black">{label}</p>
                      <p className="text-[11px] text-gray-600 tabular-nums">
                        Recargo {assume[(key + 'Pct') as 'directoPct' | 'grupoPct' | 'distribuidorPct']} % sobre el coste completo (= {t.marginOnPricePct.toFixed(0)} % del precio de venta) · beneficio {eur(t.profit)} €/ud
                        {today != null && (
                          <span className={below ? 'text-red-600 font-semibold' : ''}>
                            {' · hoy '}{eur(today)} €{key === 'distribuidor' && clientPrices && clientPrices.max !== clientPrices.min ? ' (mín.)' : ''}{below ? ' — por debajo' : ''}
                          </span>
                        )}
                      </p>
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                      <span className="text-base font-bold text-[#1E2B28] tabular-nums">{eur(t.price)} €</span>
                      {key === 'grupo' && (
                        <button type="button" onClick={() => { setTouched(true); setSource('sin'); setTyped(String(t.price)) }}
                          className="text-xs font-semibold px-2 py-1 rounded-lg bg-[#1E2B28] text-white hover:bg-[#141F1C]">Usar</button>
                      )}
                    </div>
                  </div>
                )
              })}
            </div>

            <p className="text-[11px] text-gray-600 tabular-nums">
              Si el distribuidor se queda un {assume.distMarginPct} % de margen, venderá a unos <b className="text-black">{eur(rec.distributorPvp)} €</b> (sin IVA): compáralo con el mercado.
            </p>
          </>
        )}

        <button type="button" onClick={() => setShowAssume(v => !v)} className="text-[11px] font-semibold text-amber-800 underline underline-offset-2">
          {showAssume ? 'Ocultar supuestos' : 'Ver o cambiar supuestos'}
        </button>
        {showAssume && (
          <div className="grid grid-cols-2 gap-2 pt-1">
            {([
              ['laborRate', 'Mano de obra (€/hora)'],
              ['indirectPct', 'Indirectos (luz y otros, %)'],
              ['directoPct', 'Recargo cliente directo (%)'],
              ['grupoPct', 'Recargo restaurantes grupo (%)'],
              ['distribuidorPct', 'Recargo distribuidores (%)'],
              ['distMarginPct', 'Margen del distribuidor (%)'],
            ] as const).map(([k, label]) => (
              <div key={k}>
                <label className="text-[11px] text-gray-700 font-medium block mb-0.5">{label}</label>
                <input type="number" step="0.5" min="0" value={assume[k]} onChange={e => updateAssume(k, Number(e.target.value) || 0)}
                  className={small} />
              </div>
            ))}
            <p className="col-span-2 text-[11px] text-gray-500">Los recargos se aplican sobre el coste completo. Estos supuestos se recuerdan en este navegador.</p>
          </div>
        )}
        </>)}
      </div>
    </div>
  )
}

// ── Product form fields ───────────────────────────────────────────────────────

function ProductFields({
  product,
  categories,
  isNave,
}: {
  product?: Product
  categories: Category[]
  isNave?: boolean
}) {
  const [allowsBox, setAllowsBox] = useState(product?.allows_box_order ?? false)
  const [boxLabel, setBoxLabel] = useState<'caja' | 'bolsa'>(product?.box_label === 'bolsa' ? 'bolsa' : 'caja')

  return (
    <div className="space-y-3">
      <div>
        <label className="text-xs text-gray-700 font-medium block mb-1">Nombre *</label>
        <input name="name" defaultValue={product?.name} required placeholder="Ej: Aceite de oliva virgen"
          className="w-full border border-gray-200 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-[#1E2B28]" />
      </div>
      <div>
        <label className="text-xs text-gray-700 font-medium block mb-1">Descripción</label>
        <input name="description" defaultValue={product?.description ?? ''} placeholder="Opcional"
          className="w-full border border-gray-200 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-[#1E2B28]" />
      </div>
      {isNave && product?.notes_enabled && (
        <div className="rounded-lg border border-amber-200 bg-amber-50/60 p-3">
          <label className="text-xs text-amber-900 font-semibold block mb-1">Notas internas <span className="font-normal">(no las ve nadie más que la nave)</span></label>
          <textarea name="internal_notes" defaultValue={product.internal_notes ?? ''} rows={4}
            placeholder="Ej: coste de la tanda, tiempo de preparación, proveedor, rendimiento…"
            className="w-full border border-amber-200 bg-white rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-[#1E2B28]" />
        </div>
      )}
      <div>
        <label className="text-xs text-gray-700 font-medium block mb-1">URL de imagen</label>
        <input name="image_url" type="url" defaultValue={product?.image_url ?? ''} placeholder="https://... (pega una URL de imagen)"
          className="w-full border border-gray-200 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-[#1E2B28]" />
      </div>
      <div>
        <label className="text-xs text-gray-700 font-medium block mb-1">Categorías (puedes marcar varias)</label>
        <div className="border border-gray-200 rounded-lg p-2.5 max-h-36 overflow-y-auto space-y-1">
          {categories.length === 0 && <p className="text-xs text-gray-600 px-1">No hay categorías creadas</p>}
          {categories.map(c => (
            <label key={c.id} className="flex items-center gap-2 px-1 py-1 rounded hover:bg-gray-50 cursor-pointer text-sm">
              <input
                type="checkbox"
                name="category_ids"
                value={c.id}
                defaultChecked={product ? catIdsOf(product).includes(c.id) : false}
                className="accent-[#1E2B28]"
              />
              <ColorDot color={c.color} />
              {c.name}
            </label>
          ))}
        </div>
      </div>
      <div className="grid grid-cols-2 gap-3">
        {/* En la nave el precio lo marca SOLO la calculadora de arriba (price_override).
            No se renderiza un segundo campo "price" porque arrastraba el valor viejo e
            impedía borrar el precio: al vaciar la calculadora, el precio queda en 0. */}
        {!isNave && (
          <div>
            <label className="text-xs text-gray-700 font-medium block mb-1">Precio (€) *</label>
            <input name="price" type="number" step="0.0001" min="0"
              defaultValue={product?.price ?? 0}
              required
              className="w-full border border-gray-200 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-[#1E2B28]" />
          </div>
        )}
        <div>
          <label className="text-xs text-gray-700 font-medium block mb-1">Unidad *</label>
          <select name="unit" defaultValue={product?.unit ?? 'kg'}
            className="w-full border border-[#1E2B28]/25 bg-[#1E2B28]/10 text-black rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-[#1E2B28]">
            {UNIT_OPTIONS.map(u => <option key={u.value} value={u.value}>{u.label}</option>)}
          </select>
        </div>
      </div>
      <div className="grid grid-cols-2 gap-3">
        <div>
          <label className="text-xs text-gray-700 font-medium block mb-1">Cant. mínima</label>
          <input name="min_order_quantity" type="number" step="0.001" min="0" defaultValue={product?.min_order_quantity ?? 1}
            className="w-full border border-gray-200 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-[#1E2B28]" />
        </div>
        <div>
          <label className="text-xs text-gray-700 font-medium block mb-1">Incremento</label>
          <input name="order_increment" type="number" step="0.001" min="0" defaultValue={product?.order_increment ?? 1}
            className="w-full border border-gray-200 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-[#1E2B28]" />
        </div>
      </div>
      {/* ── Cajón ──────────────────────────────────────────────────────── */}
      <div className="bg-blue-50 border border-blue-200 rounded-xl p-3 space-y-2">
        <label className="flex items-center gap-2 cursor-pointer text-sm font-medium text-blue-900">
          <input
            type="checkbox"
            name="allows_box_order"
            value="true"
            checked={allowsBox}
            onChange={e => setAllowsBox(e.target.checked)}
            className="accent-[#1E2B28] w-4 h-4"
          />
          Se puede pedir también por caja o bolsa
        </label>
        {allowsBox && (
          <div>
            <label className="text-xs text-blue-800 font-medium block mb-1">Se pide por</label>
            <select
              name="box_label"
              value={boxLabel}
              onChange={e => setBoxLabel(e.target.value === 'bolsa' ? 'bolsa' : 'caja')}
              className="w-full mb-2 border border-blue-200 bg-white rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-[#1E2B28]"
            >
              <option value="caja">Caja</option>
              <option value="bolsa">Bolsa</option>
            </select>
            <label className="text-xs text-blue-800 font-medium block mb-1">
              Unidades aproximadas por {boxLabel} *
            </label>
            <input
              name="box_units"
              type="number"
              min="1"
              step="1"
              required={allowsBox}
              defaultValue={product?.box_units ?? ''}
              placeholder="Ej: 700"
              className="w-full border border-blue-200 bg-white rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-[#1E2B28]"
            />
            <p className="text-xs text-blue-700 mt-1">
              Se pedirán {boxLabel}s enteras. La nave ajustará las unidades exactas al preparar y el albarán y el precio se recalculan.
            </p>
          </div>
        )}
      </div>
    </div>
  )
}

// ── Historial de coste del producto (solo nave) ─────────────────────────────

function CostHistory({ productId }: { productId: string }) {
  const [open, setOpen] = useState(false)
  const [rows, setRows] = useState<CostHistoryEntry[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)

  const money = (v: number | null) => (v == null || !(v > 0) ? '—' : (v < 1 ? v.toFixed(3) : v.toFixed(2)).replace('.', ',') + ' €')
  const day = (iso: string) => new Date(iso).toLocaleDateString('es-ES', { day: 'numeric', month: 'short', year: 'numeric' })
  const pctOf = (m: number | null) => (m == null ? '—' : (Math.round(m * 1000) / 10).toString().replace('.', ',') + ' %')
  const diff = (a: number | null, b: number | null) => (a && a > 0 && b != null ? ((b / a) - 1) * 100 : null)

  async function toggle() {
    const next = !open
    setOpen(next)
    if (!next) return
    setLoading(true); setError(null)
    try { setRows(await getProductCostHistory(productId)) }
    catch (e) { setError(e instanceof Error ? e.message : 'No se pudo leer el historial') }
    finally { setLoading(false) }
  }

  const first = rows && rows.length > 0 ? rows[rows.length - 1] : null

  return (
    <div className="border border-gray-200 rounded-xl">
      <button type="button" onClick={toggle} aria-expanded={open} className="w-full flex items-center gap-2 px-3 py-2.5 text-left">
        <History className="w-3.5 h-3.5 text-gray-600" />
        <span className="text-xs font-semibold text-gray-700 uppercase tracking-wide">Historial de coste y margen</span>
        <ChevronDown className={'w-4 h-4 text-gray-500 ml-auto transition-transform ' + (open ? 'rotate-180' : '')} />
      </button>
      {open && (
        <div className="px-3 pb-3 space-y-1.5">
          {loading && <p className="text-xs text-gray-600">Cargando…</p>}
          {error && <p className="text-xs text-red-600">{error}</p>}
          {rows && rows.length === 0 && (
            <p className="text-xs text-gray-600">Aún no hay cambios apuntados. Cuando cambies el coste, el margen o el precio y guardes, aquí quedará lo que valía antes y la fecha.</p>
          )}
          {rows && rows.map((r, i) => {
            const costChanged = Math.round((r.old_cost ?? 0) * 10000) !== Math.round((r.new_cost ?? 0) * 10000)
            const priceChanged = Math.round((r.old_price ?? 0) * 10000) !== Math.round((r.new_price ?? 0) * 10000)
            const marginChanged = Math.round((r.old_margin ?? 0) * 10000) !== Math.round((r.new_margin ?? 0) * 10000)
            const pc = diff(r.old_cost, r.new_cost)
            const parts: React.ReactNode[] = []
            if (costChanged) parts.push(<span key="c">Coste <b>{money(r.old_cost)}</b> → <b>{money(r.new_cost)}</b>{pc != null && <span className={pc > 0 ? 'text-red-600' : 'text-green-700'}> ({pc > 0 ? '+' : ''}{pc.toFixed(1).replace('.', ',')} %)</span>}</span>)
            if (marginChanged) parts.push(<span key="m">Margen <b>{pctOf(r.old_margin)}</b> → <b>{pctOf(r.new_margin)}</b></span>)
            if (priceChanged) parts.push(<span key="p" className="text-gray-700">Precio sin IVA {money(r.old_price)} → {money(r.new_price)}</span>)
            return (
              <div key={i} className="flex items-baseline gap-2 text-xs tabular-nums">
                <span className="text-gray-600 w-24 shrink-0">{day(r.changed_at)}</span>
                <span className="text-black">
                  {parts.map((p, k) => <span key={k}>{k > 0 && <span className="text-gray-400"> · </span>}{p}</span>)}
                </span>
              </div>
            )
          })}
          {first && first.old_cost != null && first.old_cost > 0 && (
            <div className="flex items-baseline gap-2 text-xs tabular-nums border-t border-gray-100 pt-1.5">
              <span className="text-gray-600 w-24 shrink-0">Hasta {day(first.changed_at)}</span>
              <span className="text-black">Coste <b>{money(first.old_cost)}</b> <span className="text-gray-500">(valor inicial)</span></span>
            </div>
          )}
        </div>
      )}
    </div>
  )
}

// ── Edit modal ────────────────────────────────────────────────────────────────

function EditModal({
  product, categories, isNave, onClose,
}: {
  product: Product; categories: Category[]; isNave?: boolean; onClose: () => void
}) {
  const [pending, startTransition] = useTransition()
  const [done, setDone] = useState(false)
  const [saveError, setSaveError] = useState<string | null>(null)
  function handleSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault()
    const fd = new FormData(e.currentTarget)
    setSaveError(null)
    startTransition(async () => {
      try {
        await updateProduct(product.id, fd)
        setDone(true)
        setTimeout(onClose, 600)
      } catch (err: any) {
        setSaveError(err?.message ?? 'No se pudo guardar el producto')
      }
    })
  }
  return (
    <div className="fixed inset-0 bg-black/40 z-50 flex items-start justify-center p-4 overflow-y-auto">
      <div className="bg-white rounded-2xl shadow-xl w-full max-w-md my-4">
        <div className="flex items-center justify-between px-6 pt-5 pb-4 border-b border-gray-100">
          <h2 className="font-semibold text-black">Editar producto</h2>
          <button onClick={onClose} className="text-gray-600 hover:text-gray-600"><X className="w-5 h-5" /></button>
        </div>
        <form onSubmit={handleSubmit} className="px-6 py-4 space-y-4">
          {isNave && (
            <PricingCalculator
              cost_price={product.cost_price}
              margin={product.margin}
              iva_rate={product.iva_rate}
              fallbackPrice={product.price}
              batch_units={product.batch_units}
              labor_hours={product.labor_hours}
              batch_cost={product.batch_cost}
              laborEnabled={product.labor_enabled}
              costEnabled={product.cost_enabled}
              packaging_cost={product.packaging_cost}
              packEnabled={product.pack_enabled}
              batch_detail={product.batch_detail}
              detailEnabled={product.detail_enabled}
              clientPrices={product.client_prices}
              unit={product.unit}
            />
          )}
          {isNave && <CostHistory productId={product.id} />}
          <ProductFields product={product} categories={categories} isNave={isNave} />
          {saveError && (
            <p className="text-sm text-red-600 bg-red-50 border border-red-200 rounded-lg px-3 py-2">{saveError}</p>
          )}
          <div className="flex gap-2">
            <button type="button" onClick={onClose} className="flex-1 border border-gray-200 text-gray-600 rounded-lg py-2 text-sm font-medium hover:bg-gray-50">Cancelar</button>
            <button type="submit" disabled={pending || done} className="flex-1 bg-[#1E2B28] text-white rounded-lg py-2 text-sm font-medium hover:bg-[#141F1C] disabled:opacity-60">
              {done ? '✓ Guardado' : pending ? 'Guardando...' : 'Guardar'}
            </button>
          </div>
        </form>
      </div>
    </div>
  )
}

// ── New product modal ─────────────────────────────────────────────────────────

function NuevoModal({
  categories, defaultCategoryId, isNave, tanda, onClose,
}: {
  categories: Category[]; defaultCategoryId?: string; isNave?: boolean; tanda?: TandaColumns; onClose: () => void
}) {
  const [warning, setWarning] = useState<string | null>(null)
  const [pending, startTransition] = useTransition()
  const [done, setDone] = useState(false)
  const [allowsBox, setAllowsBox] = useState(false)
  const [boxLabel, setBoxLabel] = useState<'caja' | 'bolsa'>('caja')
  const [unit, setUnit] = useState<string>(UNIT_OPTIONS[0].value)
  function handleSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault()
    const fd = new FormData(e.currentTarget)
    setWarning(null)
    startTransition(async () => {
      try {
        const { warning } = await createProduct(fd)
        setDone(true)
        if (warning) setWarning(warning) // se deja abierto para que se lea
        else setTimeout(onClose, 600)
      } catch {
        // Puede haberse creado aunque no llegue la respuesta
        setWarning('No se ha podido confirmar. Antes de volver a intentarlo, mira en la lista si el producto ya aparece.')
      }
    })
  }

  const catForSelect = defaultCategoryId ?? ''

  return (
    <div className="fixed inset-0 bg-black/40 z-50 flex items-start justify-center p-4 overflow-y-auto">
      <div className="bg-white rounded-2xl shadow-xl w-full max-w-md my-4">
        <div className="flex items-center justify-between px-6 pt-5 pb-4 border-b border-gray-100">
          <h2 className="font-semibold text-black">Nuevo producto</h2>
          <button onClick={onClose} className="text-gray-600 hover:text-gray-600"><X className="w-5 h-5" /></button>
        </div>
        <form onSubmit={handleSubmit} className="px-6 py-4 space-y-4">
          {/* La unidad va primero porque la calculadora cuenta en ella.
              shortcut: si se cambia después de rellenar la tanda, las unidades se recalculan al tocar un ingrediente o envase */}
          <div>
            <label className="text-xs text-gray-700 font-medium block mb-1">Unidad *</label>
            <select name="unit" value={unit} onChange={e => setUnit(e.target.value)} className="w-full border border-[#1E2B28]/25 bg-[#1E2B28]/10 text-black rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-[#1E2B28]">
              {UNIT_OPTIONS.map(u => <option key={u.value} value={u.value}>{u.label}</option>)}
            </select>
          </div>
          {isNave && (
            <PricingCalculator iva_rate={0.10} isNew unit={unit}
              laborEnabled={tanda?.labor} costEnabled={tanda?.cost} packEnabled={tanda?.pack} detailEnabled={tanda?.detail} />
          )}
          {/* Inline fields (same as ProductFields but with defaultCategoryId) */}
          <div className="space-y-3">
            <div>
              <label className="text-xs text-gray-700 font-medium block mb-1">Nombre *</label>
              <input name="name" required placeholder="Ej: Aceite de oliva virgen"
                className="w-full border border-gray-200 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-[#1E2B28]" />
            </div>
            <div>
              <label className="text-xs text-gray-700 font-medium block mb-1">Descripción</label>
              <input name="description" placeholder="Opcional"
                className="w-full border border-gray-200 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-[#1E2B28]" />
            </div>
            <div>
              <label className="text-xs text-gray-700 font-medium block mb-1">Categorías (puedes marcar varias)</label>
              <div className="border border-gray-200 rounded-lg p-2.5 max-h-36 overflow-y-auto space-y-1">
                {categories.length === 0 && <p className="text-xs text-gray-600 px-1">No hay categorías creadas</p>}
                {categories.map(c => (
                  <label key={c.id} className="flex items-center gap-2 px-1 py-1 rounded hover:bg-gray-50 cursor-pointer text-sm">
                    <input type="checkbox" name="category_ids" value={c.id} defaultChecked={c.id === catForSelect} className="accent-[#1E2B28]" />
                    <ColorDot color={c.color} />
                    {c.name}
                  </label>
                ))}
              </div>
            </div>
            <div>
              <label className="text-xs text-gray-700 font-medium block mb-1">
                {isNave ? 'Precio sin IVA (€)' : 'Precio (€) *'}
              </label>
              <input name="price" type="number" step="0.0001" min="0" defaultValue="0"
                required={!isNave}
                className={`w-full border rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-[#1E2B28] ${
                  isNave ? 'border-gray-100 bg-gray-50 text-gray-600' : 'border-gray-200'
                }`} />
              {isNave && <p className="text-xs text-gray-600 mt-0.5">Se calcula arriba</p>}
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="text-xs text-gray-700 font-medium block mb-1">Cant. mínima</label>
                <input name="min_order_quantity" type="number" step="0.001" min="0" defaultValue="1"
                  className="w-full border border-gray-200 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-[#1E2B28]" />
              </div>
              <div>
                <label className="text-xs text-gray-700 font-medium block mb-1">Incremento</label>
                <input name="order_increment" type="number" step="0.001" min="0" defaultValue="1"
                  className="w-full border border-gray-200 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-[#1E2B28]" />
              </div>
            </div>
            {/* ── Cajón ──────────────────────────────────────────────── */}
            <div className="bg-blue-50 border border-blue-200 rounded-xl p-3 space-y-2">
              <label className="flex items-center gap-2 cursor-pointer text-sm font-medium text-blue-900">
                <input
                  type="checkbox"
                  name="allows_box_order"
                  value="true"
                  checked={allowsBox}
                  onChange={e => setAllowsBox(e.target.checked)}
                  className="accent-[#1E2B28] w-4 h-4"
                />
                Se puede pedir también por caja o bolsa
              </label>
              {allowsBox && (
                <div>
                  <label className="text-xs text-blue-800 font-medium block mb-1">Se pide por</label>
                  <select
                    name="box_label"
                    value={boxLabel}
                    onChange={e => setBoxLabel(e.target.value === 'bolsa' ? 'bolsa' : 'caja')}
                    className="w-full mb-2 border border-blue-200 bg-white rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-[#1E2B28]"
                  >
                    <option value="caja">Caja</option>
                    <option value="bolsa">Bolsa</option>
                  </select>
                  <label className="text-xs text-blue-800 font-medium block mb-1">
                    Unidades aproximadas por {boxLabel} *
                  </label>
                  <input
                    name="box_units"
                    type="number"
                    min="1"
                    step="1"
                    required
                    placeholder="Ej: 700"
                    className="w-full border border-blue-200 bg-white rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-[#1E2B28]"
                  />
                  <p className="text-xs text-blue-700 mt-1">
                    Se pedirán {boxLabel}s enteras. La nave ajustará las unidades exactas al preparar y el albarán y el precio se recalculan.
                  </p>
                </div>
              )}
            </div>
          </div>

          {warning && <p className="text-sm text-amber-800 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2">{warning}</p>}
          <div className="flex gap-2 pt-1">
            <button type="button" onClick={onClose} className="flex-1 border border-gray-200 text-gray-600 rounded-lg py-2 text-sm font-medium hover:bg-gray-50">{warning ? 'Cerrar' : 'Cancelar'}</button>
            <button type="submit" disabled={pending || done} className="flex-1 bg-[#1E2B28] text-white rounded-lg py-2 text-sm font-medium hover:bg-[#141F1C] disabled:opacity-60">
              {done ? '✓ Creado' : pending ? 'Creando...' : 'Crear producto'}
            </button>
          </div>
        </form>
      </div>
    </div>
  )
}

// ── Products table ────────────────────────────────────────────────────────────

function ProductsTable({
  products, categories, isNave, onEdit, showApprove,
}: {
  products: Product[]; categories: Category[]; isNave?: boolean; onEdit: (p: Product) => void; showApprove?: boolean
}) {
  // En pantalla grande (xl) es una tabla alineada; en menores, cada producto
  // es una tarjeta con sus datos etiquetados — así nada se corta por la derecha.
  const cols = isNave
    ? 'xl:grid-cols-[minmax(0,1fr)_84px_72px_84px_104px_80px_120px_150px]'
    : 'xl:grid-cols-[minmax(0,1fr)_100px_80px_120px_150px]'
  const head = 'text-xs text-gray-600 font-medium'
  return (
    <div>
      <div className={`hidden xl:grid ${cols} items-center gap-3 px-4 py-2.5 bg-gray-50 border-y border-gray-100`}>
        <span className={head}>Producto</span>
        {isNave ? (
          <>
            <span className={`${head} text-right`}>Coste</span>
            <span className={`${head} text-right`}>Margen</span>
            <span className={`${head} text-right`}>Sin IVA</span>
            <span className={`${head} text-right !text-amber-600`}>Con IVA</span>
          </>
        ) : (
          <span className={`${head} text-right`}>Precio</span>
        )}
        <span className={head}>Unidad</span>
        <span className={`${head} text-center`}>Visibilidad</span>
        <span />
      </div>
      <div className="xl:divide-y-0">
        {products.map(p => (
          <ProductRow key={p.id} p={p} categories={categories} isNave={isNave} onEdit={onEdit} showApprove={showApprove} cols={cols} />
        ))}
      </div>
    </div>
  )
}

function ProductRow({
  p, categories, isNave, onEdit, showApprove, cols,
}: {
  p: Product; categories: Category[]; isNave?: boolean; onEdit: (p: Product) => void; showApprove?: boolean; cols: string
}) {
  const [hidden, setHidden] = useState(false)
  if (hidden) return null

  const hasCost = Number(p.cost_price) > 0
  const marginPct = Math.round((Number(p.margin) || 0) * 100)
  const ivaPct    = Math.round((Number(p.iva_rate) || 0) * 100)
  const pFinal    = finalPrice(p)
  const lbl = 'text-[10px] font-semibold uppercase tracking-wide text-gray-500 mb-0.5 xl:hidden'

  return (
    <div className={`px-4 py-4 border-b border-gray-100 last:border-0 transition-colors xl:grid ${cols} xl:items-center xl:gap-3 ${!p.is_active ? 'bg-sky-50 border-l-4 border-l-sky-400 hover:bg-sky-100/70' : 'hover:bg-gray-50/60'}`}>
      {/* Producto */}
      <div className="flex items-start gap-2 min-w-0">
        <Package className="w-4 h-4 text-gray-500 shrink-0 mt-0.5" />
        <div className="min-w-0">
          <p className="font-semibold text-black leading-tight">{p.name}</p>
          {!p.is_active && <span className="inline-block mt-1 text-[10px] font-semibold uppercase tracking-wide text-sky-800 bg-sky-100 border border-sky-300 rounded-full px-2 py-0.5">No visible para restaurantes</span>}
          {p.description && <p className="text-xs text-gray-600 mt-0.5">{p.description}</p>}
          {isNave && p.internal_notes && (
            <p className="text-xs text-amber-900 bg-amber-50 border border-amber-200 rounded-md px-2 py-1 mt-1 whitespace-pre-line line-clamp-3" title="Nota interna (solo la nave)">
              <span className="font-semibold">Nota:</span> {p.internal_notes}
            </p>
          )}
          {(() => {
            const ids = catIdsOf(p).filter(cid => categories.some(cat => cat.id === cid))
            return (
              <div className="flex flex-wrap gap-1 mt-1">
                {ids.length === 0 && (
                  <span className="text-[10px] px-1.5 py-0.5 rounded-full bg-red-50 text-red-700 border border-red-200">Sin categoría</span>
                )}
                {ids.map(cid => {
                  const c = categories.find(cat => cat.id === cid)!
                  return (
                    <span key={cid} className="flex items-center gap-1 text-[10px] px-1.5 py-0.5 rounded-full bg-gray-100 text-gray-700">
                      <ColorDot color={c.color} />{c.name}
                    </span>
                  )
                })}
              </div>
            )
          })()}
        </div>
      </div>

      {/* Precios */}
      {isNave ? (
        <div className="grid grid-cols-4 gap-3 mt-3 xl:contents">
          <div className="xl:text-right">
            <p className={lbl}>Coste</p>
            <p className="text-sm tabular-nums text-gray-700">{hasCost ? `${Number(p.cost_price).toFixed(2)} €` : '—'}</p>
          </div>
          <div className="xl:text-right">
            <p className={lbl}>Margen</p>
            {hasCost
              ? <span className="inline-block bg-amber-50 text-amber-700 px-1.5 py-0.5 rounded font-semibold text-sm tabular-nums">{marginPct}%</span>
              : <span className="text-sm text-gray-700">—</span>}
          </div>
          <div className="xl:text-right">
            <p className={lbl}>Sin IVA</p>
            <p className="text-sm tabular-nums text-gray-700 font-medium">{Number(p.price).toFixed(2)} €</p>
          </div>
          <div className="xl:text-right">
            <p className={`${lbl} !text-amber-600`}>Con IVA</p>
            <p className="text-base font-bold text-[#1E2B28] tabular-nums leading-tight">{pFinal.toFixed(2)} €</p>
            {ivaPct > 0 && <p className="text-xs text-gray-600">IVA {ivaPct}%</p>}
          </div>
        </div>
      ) : (
        <div className="mt-3 xl:mt-0 xl:text-right">
          <p className={lbl}>Precio</p>
          <p className="font-bold text-[#1E2B28]">{Number(p.price).toFixed(2)} €</p>
        </div>
      )}

      {/* Unidad, visibilidad y acciones */}
      <div className="flex items-center justify-between flex-wrap gap-x-4 gap-y-2 mt-3 xl:mt-0 xl:contents">
        <div className="xl:text-left">
          <p className={lbl}>Unidad</p>
          <p className="text-sm text-gray-700">{unitLabel(p.unit)}</p>
        </div>
        <div className="xl:text-center">
          <p className={lbl}>Visibilidad</p>
          <ToggleActiveButton product={p} />
        </div>
        <div className="flex items-center justify-end gap-2 flex-wrap">
          {showApprove && (
            <ApproveWithoutCostButton product={p} onApproved={() => setHidden(true)} />
          )}
          <button
            onClick={() => onEdit(p)}
            className="flex items-center gap-1.5 px-3 py-2 rounded-lg bg-[#1E2B28]/[0.07] text-[#1E2B28] text-xs font-semibold hover:bg-[#1E2B28]/15 transition-colors"
          >
            <Pencil className="w-3.5 h-3.5" /> Editar
          </button>
          <DeleteButton product={p} onDeleted={() => setHidden(true)} />
        </div>
      </div>
    </div>
  )
}

// ── Category section (collapsible) ───────────────────────────────────────────

function CategorySection({
  categoryId, name, color, products, pageProducts, categories, isNave, onEdit, onAddProduct, canProtect, isProtected,
}: {
  categoryId: string; name: string; color: string | null
  /** TODOS los productos de la categoría (cuentas y acciones como «Mover todos»). */
  products: Product[]
  /** Los que se dibujan en esta página (paginación). Por defecto, todos. */
  pageProducts?: Product[]
  categories: Category[]; isNave?: boolean
  onEdit: (p: Product) => void; onAddProduct: (catId: string) => void
  canProtect?: boolean; isProtected?: boolean
}) {
  // Estado mostrado: lo que acabo de cambiar, o si no, lo que dice el servidor.
  const [protOverride, setProtOverride] = useState<boolean | null>(null)
  const prot = protOverride ?? !!isProtected
  const [protBusy, setProtBusy] = useState(false)
  async function toggleProtect() {
    setProtBusy(true)
    const res = await setCategoryProtected(categoryId, !prot)
    if (res.ok) setProtOverride(!prot)
    else alert(res.error ?? 'No se pudo cambiar')
    setProtBusy(false)
  }
  const [open, setOpen] = useState(true)
  const [moving, setMoving] = useState(false)
  const [moveError, setMoveError] = useState<string | null>(null)
  const [movePending, startMoveTransition] = useTransition()
  const visibleCount = products.filter(p => p.is_active).length
  const hiddenCount  = products.length - visibleCount
  const otherCategories = categories.filter(c => c.id !== categoryId)

  function handleMoveAll(targetId: string) {
    if (!targetId) return
    setMoving(false)
    setMoveError(null)
    startMoveTransition(async () => {
      try {
        await moveProductsToCategory(products.map(p => p.id), targetId)
      } catch (e: any) {
        setMoveError(e.message ?? 'No se pudo mover')
        setTimeout(() => setMoveError(null), 3000)
      }
    })
  }

  return (
    <div className="bg-white rounded-xl border border-gray-100 overflow-hidden">
      <div
        role="button"
        tabIndex={0}
        onClick={() => setOpen(v => !v)}
        onKeyDown={e => { if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); setOpen(v => !v) } }}
        className="w-full flex flex-wrap items-center gap-x-3 gap-y-2 px-4 py-3.5 hover:bg-gray-50 transition-colors text-left cursor-pointer"
      >
        <ColorDot color={color} />
        <span className="font-semibold text-black flex-1">{name}{prot && <Lock className="inline w-3.5 h-3.5 ml-2 text-amber-600 -mt-0.5" aria-label="Protegida con código" />}</span>
        <div className="flex items-center gap-2 text-xs text-gray-600">
          <span className="bg-gray-100 px-2 py-0.5 rounded-full">{products.length} productos</span>
          {visibleCount > 0 && <span className="bg-green-50 text-green-600 px-2 py-0.5 rounded-full">{visibleCount} visibles</span>}
          {hiddenCount  > 0 && <span className="bg-gray-100 text-gray-600 px-2 py-0.5 rounded-full">{hiddenCount} ocultos</span>}
        </div>
        {isNave && products.length > 0 && (
          <div onClick={e => e.stopPropagation()}>
            <ProductExportMenu products={products} categories={categories} categoryId={categoryId === '__none__' ? undefined : categoryId} label={name} />
          </div>
        )}
        {categoryId !== '__none__' && products.length > 0 && (
          moving ? (
            <select
              autoFocus
              onClick={e => e.stopPropagation()}
              onChange={e => handleMoveAll(e.target.value)}
              disabled={movePending}
              defaultValue=""
              className="text-xs border border-[#1E2B28]/25 bg-[#1E2B28]/10 text-black rounded-lg px-2 py-1 focus:outline-none focus:ring-2 focus:ring-[#1E2B28]"
            >
              <option value="" disabled>Mover todos a...</option>
              {otherCategories.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
            </select>
          ) : (
            <button
              onClick={e => { e.stopPropagation(); setMoving(true) }}
              className="text-xs text-gray-700 border border-gray-200 hover:text-[#1E2B28] hover:bg-gray-50 px-3 py-1.5 rounded-lg transition-colors font-medium"
              title="Mover todos los productos de esta categoría a otra"
            >
              Mover todos
            </button>
          )
        )}
        {moveError && <span className="text-xs text-red-600">{moveError}</span>}
        {canProtect && categoryId !== '__none__' && (
          <button
            onClick={e => { e.stopPropagation(); toggleProtect() }}
            disabled={protBusy}
            className={`flex items-center gap-1 text-xs px-3 py-1.5 rounded-lg border font-semibold transition-colors disabled:opacity-50 ${prot ? 'bg-amber-50 border-amber-300 text-amber-800 hover:bg-amber-100' : 'border-gray-200 text-gray-700 hover:bg-gray-50'}`}
            title={prot ? 'Quitar la protección con código' : 'Pedir el código para ver esta categoría'}
          >
            {prot ? <Lock className="w-3.5 h-3.5" /> : <LockOpen className="w-3.5 h-3.5" />}
            {prot ? 'Protegida' : 'Proteger'}
          </button>
        )}
        <button
          onClick={e => { e.stopPropagation(); onAddProduct(categoryId) }}
          className="flex items-center gap-1 text-xs text-[#1E2B28] border border-[#1E2B28]/30 hover:bg-green-50 px-3 py-1.5 rounded-lg transition-colors font-semibold"
          title={`Añadir producto en ${name}`}
        >
          <Plus className="w-3.5 h-3.5" />Añadir
        </button>
        {open ? <ChevronDown className="w-4 h-4 text-gray-600" /> : <ChevronRight className="w-4 h-4 text-gray-600" />}
      </div>
      {open && (
        products.length > 0
          ? <ProductsTable products={pageProducts ?? products} categories={categories} isNave={isNave} onEdit={onEdit} />
          : <p className="text-xs text-gray-600 px-6 py-4">Sin productos. Pulsa "Añadir" para crear el primero.</p>
      )}
    </div>
  )
}

// ── Category management tab ───────────────────────────────────────────────────

function MergeCategoriesPanel({ categories }: { categories: Category[] }) {
  const [fromId, setFromId] = useState('')
  const [toId, setToId]     = useState('')
  const [pending, startTransition] = useTransition()
  const [done, setDone] = useState(false)
  const [error, setError] = useState<string | null>(null)

  function handleMerge() {
    if (!fromId || !toId || fromId === toId) return
    setError(null)
    startTransition(async () => {
      try {
        await mergeCategories(fromId, toId)
        setDone(true)
        setFromId(''); setToId('')
        setTimeout(() => setDone(false), 2000)
      } catch (e: any) {
        setError(e.message ?? 'No se pudo fusionar')
        setTimeout(() => setError(null), 3000)
      }
    })
  }

  return (
    <div className="bg-white rounded-xl border border-gray-100 p-4 space-y-2">
      <p className="text-sm font-medium text-black">Fusionar categorías duplicadas</p>
      <p className="text-xs text-gray-600">Mueve todos los productos de una categoría a otra y borra la primera.</p>
      <div className="flex flex-wrap items-center gap-2 pt-1">
        <select value={fromId} onChange={e => setFromId(e.target.value)}
          className="border border-[#1E2B28]/25 bg-[#1E2B28]/10 text-black rounded-lg px-2.5 py-1.5 text-sm focus:outline-none focus:ring-2 focus:ring-[#1E2B28]">
          <option value="">Categoría a eliminar...</option>
          {categories.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
        </select>
        <span className="text-gray-600 text-sm">→</span>
        <select value={toId} onChange={e => setToId(e.target.value)}
          className="border border-[#1E2B28]/25 bg-[#1E2B28]/10 text-black rounded-lg px-2.5 py-1.5 text-sm focus:outline-none focus:ring-2 focus:ring-[#1E2B28]">
          <option value="">Pasar sus productos a...</option>
          {categories.filter(c => c.id !== fromId).map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
        </select>
        <button
          onClick={handleMerge}
          disabled={!fromId || !toId || pending}
          className="bg-[#1E2B28] text-white text-sm font-medium px-3 py-1.5 rounded-lg hover:bg-[#141F1C] disabled:opacity-40 transition-colors"
        >
          {done ? '✓ Fusionadas' : pending ? 'Fusionando...' : 'Fusionar'}
        </button>
        {error && <span className="text-xs text-red-600">{error}</span>}
      </div>
    </div>
  )
}

// ── Favoritos por restaurante ─────────────────────────────────────────────────
// Catálogo personalizado: marca qué productos pide habitualmente cada
// restaurante (o que la nave elabora en exclusiva para él), agrupados por
// categoría para encontrarlos rápido. El restaurante los verá luego en una
// pestaña "Favoritos" dentro de su propio catálogo.

function FavoritosManager({
  products, categories, restaurants, favorites,
}: {
  products: Product[]; categories: Category[]; restaurants: Restaurant[]; favorites: Favorite[]
}) {
  const [restaurantId, setRestaurantId] = useState(restaurants[0]?.id ?? '')
  const [search, setSearch] = useState('')
  const [favSet, setFavSet] = useState(() => new Set(favorites.map(f => `${f.organization_id}:${f.product_id}`)))
  // Selección "en curso" de esta tanda — no se guarda hasta pulsar Guardar.
  const [staged, setStaged] = useState<Set<string>>(new Set())
  const [error, setError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)

  function isFav(productId: string) { return favSet.has(`${restaurantId}:${productId}`) }

  function selectRestaurant(id: string) {
    setRestaurantId(id)
    setStaged(new Set())
  }

  function toggleStaged(productId: string) {
    setStaged(prev => {
      const n = new Set(prev)
      n.has(productId) ? n.delete(productId) : n.add(productId)
      return n
    })
  }

  async function removeFavorite(productId: string) {
    const key = `${restaurantId}:${productId}`
    setFavSet(prev => { const n = new Set(prev); n.delete(key); return n })
    try {
      await setFavoriteProduct(restaurantId, productId, false)
    } catch {
      setFavSet(prev => new Set(prev).add(key))
      setError('No se pudo quitar, inténtalo de nuevo')
      setTimeout(() => setError(null), 3000)
    }
  }

  async function handleSave() {
    if (staged.size === 0) return
    setSaving(true)
    const ids = [...staged]
    try {
      await setFavoriteProductsBatch(restaurantId, ids)
      setFavSet(prev => {
        const n = new Set(prev)
        ids.forEach(id => n.add(`${restaurantId}:${id}`))
        return n
      })
      // Limpia la selección: los recién guardados pasan a verse como
      // favoritos confirmados, y la lista de casillas queda vacía para
      // seguir marcando la siguiente tanda sin desmarcar nada a mano.
      setStaged(new Set())
    } catch {
      setError('No se pudo guardar, inténtalo de nuevo')
      setTimeout(() => setError(null), 3000)
    } finally {
      setSaving(false)
    }
  }

  const filtered = products.filter(p =>
    p.is_active && p.name.toLowerCase().includes(search.toLowerCase())
  )

  const byCategory = useMemo(() => {
    const map: Record<string, Product[]> = {}
    const uncategorized: Product[] = []
    for (const p of filtered) {
      const ids = catIdsOf(p)
      if (ids.length > 0) { for (const id of ids) (map[id] ??= []).push(p) } else { uncategorized.push(p) }
    }
    const groups = categories
      .filter(c => map[c.id]?.length > 0)
      .map(c => ({ id: c.id, name: c.name, color: c.color, products: map[c.id] }))
    if (uncategorized.length > 0) groups.push({ id: '__none__', name: 'Sin categoría', color: '#9CA3AF', products: uncategorized })
    return groups
  }, [filtered, categories])
  const favFlat = byCategory.flatMap(g => g.products.map(p => `${g.id}:${p.id}`))
  const pagedFav = usePaged(favFlat, `${restaurantId}|${search}`)
  const favVisible = new Set(pagedFav.pageItems)

  const favCount = products.filter(p => isFav(p.id)).length

  if (restaurants.length === 0) {
    return <p className="text-sm text-gray-600">No hay restaurantes todavía.</p>
  }

  return (
    <div className="space-y-4 pb-16">
      <div className="flex flex-wrap gap-3 items-end">
        <div className="flex-1 min-w-[200px]">
          <label className="text-xs text-gray-700 font-medium block mb-1">Restaurante</label>
          <select
            value={restaurantId}
            onChange={e => selectRestaurant(e.target.value)}
            className="w-full border border-[#1E2B28]/25 bg-[#1E2B28]/10 text-black rounded-xl px-3 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-[#1E2B28]"
          >
            {restaurants.map(r => <option key={r.id} value={r.id}>{r.name}</option>)}
          </select>
        </div>
        <div className="flex-1 min-w-[200px]">
          <label className="text-xs text-gray-700 font-medium block mb-1">Buscar producto</label>
          <input
            value={search}
            onChange={e => setSearch(e.target.value)}
            placeholder="Filtrar por nombre..."
            className="w-full border border-gray-200 rounded-xl px-3 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-[#1E2B28]"
          />
        </div>
        <span className="text-xs text-amber-700 bg-amber-50 border border-amber-200 px-3 py-2 rounded-xl shrink-0">
          ⭐ {favCount} favorito{favCount !== 1 ? 's' : ''}
        </span>
      </div>

      {error && <p className="text-xs text-red-600">{error}</p>}
      <p className="text-xs text-gray-600">
        Marca los productos nuevos a añadir y pulsa <strong>Guardar</strong>. Los que ya son favoritos aparecen con la estrella rellena — pulsa la <X className="inline w-3 h-3 -mt-0.5" /> para quitarlos.
      </p>

      <div className="space-y-3">
        <PagerTop {...pagedFav} />
        {byCategory.filter(g => g.products.some(p => favVisible.has(`${g.id}:${p.id}`))).map(group => (
          <div key={group.id} className="bg-white rounded-xl border border-gray-100 overflow-hidden">
            <div className="flex items-center gap-2 px-4 py-2.5 bg-gray-50 border-b border-gray-100">
              <ColorDot color={group.color} />
              <span className="font-semibold text-sm text-black">{group.name}</span>
              <span className="text-xs text-gray-600">({group.products.length})</span>
            </div>
            <div className="divide-y divide-gray-50">
              {group.products.filter(p => favVisible.has(`${group.id}:${p.id}`)).map(p => {
                const already = isFav(p.id)
                return (
                  <div key={p.id} className="flex items-center gap-3 px-4 py-2.5">
                    {already ? (
                      <button
                        onClick={() => removeFavorite(p.id)}
                        title="Quitar de favoritos"
                        className="flex items-center justify-center w-6 h-6 rounded-md border border-amber-400 bg-amber-400 text-white shrink-0 group"
                      >
                        <Star className="w-3.5 h-3.5 fill-current group-hover:hidden" />
                        <X className="w-3.5 h-3.5 hidden group-hover:block" />
                      </button>
                    ) : (
                      <button
                        onClick={() => toggleStaged(p.id)}
                        title="Marcar para añadir"
                        className={`flex items-center justify-center w-6 h-6 rounded-md border transition-colors shrink-0 ${
                          staged.has(p.id) ? 'bg-[#1E2B28] border-[#1E2B28] text-white' : 'border-gray-300 text-transparent hover:border-[#1E2B28]'
                        }`}
                      >
                        <Star className={`w-3.5 h-3.5 ${staged.has(p.id) ? 'fill-current' : ''}`} />
                      </button>
                    )}
                    <span className="text-sm text-black flex-1 truncate">{p.name}</span>
                  </div>
                )
              })}
            </div>
          </div>
        ))}
        {byCategory.length === 0 && (
          <p className="text-sm text-gray-600 text-center py-8">Sin productos que coincidan con la búsqueda.</p>
        )}
        <Pager {...pagedFav} noun="productos" />
      </div>

      {staged.size > 0 && (
        <div className="fixed bottom-4 left-1/2 -translate-x-1/2 z-30 flex items-center gap-3 bg-white shadow-lg border border-gray-200 rounded-2xl px-4 py-3">
          <span className="text-sm font-medium text-black">{staged.size} producto{staged.size !== 1 ? 's' : ''} seleccionado{staged.size !== 1 ? 's' : ''}</span>
          <button
            onClick={() => setStaged(new Set())}
            disabled={saving}
            className="text-sm text-gray-600 hover:text-gray-700 px-2"
          >
            Cancelar
          </button>
          <button
            onClick={handleSave}
            disabled={saving}
            className="bg-[#1E2B28] hover:bg-[#141F1C] text-white text-sm font-medium px-4 py-2 rounded-xl disabled:opacity-60"
          >
            {saving ? 'Guardando...' : 'Guardar'}
          </button>
        </div>
      )}
    </div>
  )
}

function CategoriasManager({ categories, productCountByCat, lockedIds, onUnlock }: { categories: Category[]; productCountByCat: Record<string, number>; lockedIds: Set<string>; onUnlock: () => void }) {
  const [showNew, setShowNew]         = useState(false)
  const [editingCat, setEditingCat]   = useState<Category | null>(null)
  const [deletingId, setDeletingId]   = useState<string | null>(null)
  const [seedPending, startSeedTransition]     = useTransition()
  const [deletePending, startDeleteTransition] = useTransition()
  const [seedDone, setSeedDone] = useState(false)

  function handleSeed() {
    startSeedTransition(async () => { await seedDefaultCategories(); setSeedDone(true) })
  }
  function handleDeleteCat(id: string) {
    startDeleteTransition(async () => { await deleteCategory(id); setDeletingId(null) })
  }

  return (
    <div className="space-y-4">
      {categories.length > 1 && <MergeCategoriesPanel categories={categories.filter(c => !lockedIds.has(c.id))} />}
      <div className="flex items-center justify-between">
        <p className="text-sm text-gray-700">{categories.length} categorías configuradas</p>
        <div className="flex gap-2">
          <button onClick={handleSeed} disabled={seedPending || seedDone}
            className="flex items-center gap-1.5 text-xs border border-[#1E2B28] text-[#1E2B28] px-3 py-2 rounded-xl hover:bg-green-50 disabled:opacity-50 transition-colors font-medium">
            <Sparkles className="w-3.5 h-3.5" />
            {seedDone ? '✓ Insertadas' : seedPending ? 'Insertando...' : 'Categorías por defecto'}
          </button>
          <button onClick={() => setShowNew(true)}
            className="flex items-center gap-1.5 text-xs bg-[#1E2B28] text-white px-3 py-2 rounded-xl hover:bg-[#141F1C] transition-colors font-medium">
            <Plus className="w-3.5 h-3.5" /> Nueva categoría
          </button>
        </div>
      </div>

      <div className="bg-white rounded-xl border border-gray-100 divide-y divide-gray-50">
        {categories.length === 0 && (
          <div className="text-center py-12 text-gray-600">
            <Tag className="w-8 h-8 mx-auto mb-2 text-gray-200" />
            <p className="text-sm">No hay categorías</p>
            <p className="text-xs mt-1">Pulsa "Categorías por defecto" para crear las principales de un tirón</p>
          </div>
        )}
        {categories.map(cat => (
          <div key={cat.id} className="flex items-center gap-3 px-4 py-3">
            <div className="w-4 h-4 rounded-full shrink-0" style={{ background: catColor(cat.color) }} />
            {editingCat?.id === cat.id ? (
              <EditCatInline cat={cat} onClose={() => setEditingCat(null)} />
            ) : lockedIds.has(cat.id) ? (
              <>
                <span className="font-medium text-black flex-1 text-sm">{cat.name}</span>
                <button onClick={onUnlock}
                  className="flex items-center gap-1.5 text-xs font-semibold text-amber-800 bg-amber-50 border border-amber-200 px-3 py-1.5 rounded-lg hover:bg-amber-100">
                  <Lock className="w-3.5 h-3.5" /> Protegida · introducir código
                </button>
              </>
            ) : (
              <>
                <span className="font-medium text-black flex-1 text-sm">{cat.name}{cat.is_protected && <Lock className="inline w-3.5 h-3.5 ml-2 text-amber-600 -mt-0.5" aria-label="Protegida con código" />}</span>
                <span className="text-xs text-gray-600 bg-gray-100 px-2 py-0.5 rounded-full">
                  {productCountByCat[cat.id] ?? 0} productos
                </span>
                <button onClick={() => setEditingCat(cat)}
                  className="p-1.5 rounded-lg text-gray-600 hover:text-[#1E2B28] hover:bg-green-50 transition-colors">
                  <Pencil className="w-3.5 h-3.5" />
                </button>
                {deletingId === cat.id ? (
                  <div className="flex items-center gap-1">
                    <span className="text-xs text-gray-700">¿Eliminar?</span>
                    <button onClick={() => handleDeleteCat(cat.id)} disabled={deletePending}
                      className="p-1 rounded text-red-600 hover:bg-red-50"><Check className="w-4 h-4" /></button>
                    <button onClick={() => setDeletingId(null)} className="p-1 rounded text-gray-600 hover:bg-gray-100"><X className="w-4 h-4" /></button>
                  </div>
                ) : (
                  <button onClick={() => setDeletingId(cat.id)}
                    className="p-1.5 rounded-lg text-gray-700 hover:text-red-500 hover:bg-red-50 transition-colors">
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                )}
              </>
            )}
          </div>
        ))}
      </div>

      {showNew && <NewCatForm onClose={() => setShowNew(false)} />}
      <p className="text-xs text-gray-600">Al eliminar una categoría, sus productos quedan sin categoría pero no se borran.</p>
    </div>
  )
}

function EditCatInline({ cat, onClose }: { cat: Category; onClose: () => void }) {
  const [pending, startTransition] = useTransition()
  const [done, setDone] = useState(false)
  function handleSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault()
    const fd = new FormData(e.currentTarget)
    startTransition(async () => { await updateCategory(cat.id, fd); setDone(true); setTimeout(onClose, 500) })
  }
  return (
    <form onSubmit={handleSubmit} className="flex items-center gap-2 flex-1">
      <input type="color" name="color" defaultValue={cat.color ?? '#6B7280'} className="w-7 h-7 rounded cursor-pointer border border-gray-200" />
      <input name="name" defaultValue={cat.name} required className="flex-1 border border-gray-200 rounded-lg px-2 py-1 text-sm focus:outline-none focus:ring-2 focus:ring-[#1E2B28]" />
      <button type="submit" disabled={pending || done} className="p-1.5 rounded-lg bg-[#1E2B28] text-white hover:bg-[#141F1C] disabled:opacity-50"><Check className="w-3.5 h-3.5" /></button>
      <button type="button" onClick={onClose} className="p-1.5 rounded-lg text-gray-600 hover:bg-gray-100"><X className="w-3.5 h-3.5" /></button>
    </form>
  )
}

function NewCatForm({ onClose }: { onClose: () => void }) {
  const [pending, startTransition] = useTransition()
  const [done, setDone] = useState(false)
  function handleSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault()
    const fd = new FormData(e.currentTarget)
    startTransition(async () => { await createCategory(fd); setDone(true); setTimeout(onClose, 500) })
  }
  return (
    <form onSubmit={handleSubmit} className="bg-white rounded-xl border border-[#1E2B28] border-dashed px-4 py-3 flex items-center gap-3">
      <input type="color" name="color" defaultValue="#6B7280" className="w-7 h-7 rounded cursor-pointer border border-gray-200" />
      <input name="name" required placeholder="Nombre de la categoría" autoFocus
        className="flex-1 border border-gray-200 rounded-lg px-3 py-1.5 text-sm focus:outline-none focus:ring-2 focus:ring-[#1E2B28]" />
      <button type="submit" disabled={pending || done} className="bg-[#1E2B28] text-white px-3 py-1.5 rounded-lg text-sm font-medium hover:bg-[#141F1C] disabled:opacity-50">
        {done ? '✓' : pending ? '...' : 'Crear'}
      </button>
      <button type="button" onClick={onClose} className="text-gray-600 hover:text-gray-600"><X className="w-4 h-4" /></button>
    </form>
  )
}

// ── Edición masiva de precios / coste / margen ───────────────────────────────

const BULK_FIELD_LABELS: Record<BulkPricingField, string> = {
  precio_final: 'Precio final (con IVA)',
  coste: 'Precio de coste',
  margen: 'Margen',
}

function BulkPricingModal({
  products, categories, onClose,
}: {
  products: Product[]; categories: Category[]; onClose: () => void
}) {
  const [scope, setScope] = useState<'todos' | 'categoria' | 'seleccion'>('todos')
  const [selectedCats, setSelectedCats] = useState<Set<string>>(new Set())
  const [selectedProds, setSelectedProds] = useState<Set<string>>(new Set())
  const [prodSearch, setProdSearch] = useState('')
  const [field, setField] = useState<BulkPricingField>('precio_final')
  const [mode, setMode] = useState<BulkPricingMode>('fixed')
  const [value, setValue] = useState('')
  const [pending, startTransition] = useTransition()
  const [result, setResult] = useState<{ updated: number; skipped: number } | null>(null)

  const targetIds = useMemo(() => {
    if (scope === 'todos') return products.map(p => p.id)
    if (scope === 'categoria') {
      return products.filter(p => {
        const ids = catIdsOf(p)
        return ids.some(id => selectedCats.has(id))
      }).map(p => p.id)
    }
    return [...selectedProds]
  }, [scope, products, selectedCats, selectedProds])

  const filteredProds = useMemo(() =>
    products.filter(p => p.name.toLowerCase().includes(prodSearch.toLowerCase())),
    [products, prodSearch]
  )

  function toggleCat(id: string) {
    setSelectedCats(prev => { const n = new Set(prev); n.has(id) ? n.delete(id) : n.add(id); return n })
  }
  function toggleProd(id: string) {
    setSelectedProds(prev => { const n = new Set(prev); n.has(id) ? n.delete(id) : n.add(id); return n })
  }

  function handleApply() {
    const num = parseFloat(value.replace(',', '.'))
    if (isNaN(num) || num === 0 || targetIds.length === 0) return
    startTransition(async () => {
      const res = await bulkAdjustPricing(targetIds, field, mode, num)
      setResult(res)
    })
  }

  return (
    <div className="fixed inset-0 bg-black/40 z-50 flex items-start justify-center p-4 overflow-y-auto">
      <div className="bg-white rounded-2xl shadow-xl w-full max-w-lg my-4">
        <div className="flex items-center justify-between px-6 pt-5 pb-4 border-b border-gray-100">
          <h2 className="font-semibold text-black flex items-center gap-2">
            <Calculator className="w-4 h-4 text-[#1E2B28]" /> Editar precios en masa
          </h2>
          <button onClick={onClose} className="text-gray-600 hover:text-gray-600"><X className="w-5 h-5" /></button>
        </div>

        <div className="px-6 py-4 space-y-4 max-h-[70vh] overflow-y-auto">
          {/* Ámbito */}
          <div>
            <label className="text-xs text-gray-700 font-medium block mb-1.5">¿A qué productos afecta?</label>
            <div className="flex gap-1 bg-gray-100 rounded-xl p-1">
              {([['todos', 'Todos'], ['categoria', 'Por categoría'], ['seleccion', 'Selección manual']] as const).map(([k, l]) => (
                <button key={k} onClick={() => setScope(k)}
                  className={`flex-1 px-2 py-1.5 rounded-lg text-xs font-medium transition-colors ${
                    scope === k ? 'bg-white text-black shadow-sm' : 'text-gray-700 hover:text-gray-700'
                  }`}>{l}</button>
              ))}
            </div>
          </div>

          {scope === 'categoria' && (
            <div className="border border-gray-200 rounded-xl p-2.5 max-h-40 overflow-y-auto space-y-1">
              {categories.map(c => (
                <label key={c.id} className="flex items-center gap-2 px-1 py-1 rounded hover:bg-gray-50 cursor-pointer text-sm">
                  <input type="checkbox" checked={selectedCats.has(c.id)} onChange={() => toggleCat(c.id)} className="accent-[#1E2B28]" />
                  <ColorDot color={c.color} />
                  {c.name}
                </label>
              ))}
            </div>
          )}

          {scope === 'seleccion' && (
            <div className="space-y-2">
              <input type="text" placeholder="Buscar producto..." value={prodSearch} onChange={e => setProdSearch(e.target.value)}
                className="w-full border border-gray-200 rounded-lg px-3 py-1.5 text-sm focus:outline-none focus:ring-2 focus:ring-[#1E2B28]" />
              <div className="border border-gray-200 rounded-xl p-2.5 max-h-40 overflow-y-auto space-y-1">
                {filteredProds.map(p => (
                  <label key={p.id} className="flex items-center gap-2 px-1 py-1 rounded hover:bg-gray-50 cursor-pointer text-sm">
                    <input type="checkbox" checked={selectedProds.has(p.id)} onChange={() => toggleProd(p.id)} className="accent-[#1E2B28]" />
                    <span className="truncate">{p.name}</span>
                  </label>
                ))}
                {filteredProds.length === 0 && <p className="text-xs text-gray-600 px-1">Sin resultados</p>}
              </div>
            </div>
          )}

          <p className="text-xs text-gray-700 bg-gray-50 rounded-lg px-3 py-2">
            Afectará a <strong>{targetIds.length}</strong> producto{targetIds.length !== 1 ? 's' : ''}.
            {field !== 'precio_final' && ' Se saltarán los que no tengan coste puesto.'}
          </p>

          {/* Campo a modificar */}
          <div>
            <label className="text-xs text-gray-700 font-medium block mb-1.5">Campo a modificar</label>
            <div className="flex gap-1 bg-gray-100 rounded-xl p-1">
              {(['precio_final', 'coste', 'margen'] as BulkPricingField[]).map(f => (
                <button key={f} onClick={() => setField(f)}
                  className={`flex-1 px-2 py-1.5 rounded-lg text-xs font-medium transition-colors ${
                    field === f ? 'bg-white text-black shadow-sm' : 'text-gray-700 hover:text-gray-700'
                  }`}>{BULK_FIELD_LABELS[f]}</button>
              ))}
            </div>
          </div>

          {/* Operación + valor */}
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="text-xs text-gray-700 font-medium block mb-1.5">Operación</label>
              <select value={mode} onChange={e => setMode(e.target.value as BulkPricingMode)}
                className="w-full border border-[#1E2B28]/25 bg-[#1E2B28]/10 text-black rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-[#1E2B28]">
                <option value="fixed">{field === 'margen' ? 'Sumar puntos' : 'Sumar cantidad fija (€)'}</option>
                <option value="percent">Aumentar un %</option>
              </select>
            </div>
            <div>
              <label className="text-xs text-gray-700 font-medium block mb-1.5">Valor</label>
              <div className="relative">
                <input
                  type="number" step="0.01" value={value} onChange={e => setValue(e.target.value)}
                  placeholder={mode === 'fixed' ? (field === 'margen' ? '3' : '0.50') : '5'}
                  className="w-full border border-gray-200 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-[#1E2B28] pr-8"
                />
                <span className="absolute right-3 top-1/2 -translate-y-1/2 text-xs text-gray-600">
                  {mode === 'percent' ? '%' : field === 'margen' ? 'pts' : '€'}
                </span>
              </div>
            </div>
          </div>
          <p className="text-xs text-gray-600">
            Usa un valor negativo para bajar en vez de subir.
          </p>

          {result && (
            <div className="bg-green-50 border border-green-200 text-green-700 text-sm rounded-lg px-3 py-2">
              ✓ Actualizados {result.updated} producto{result.updated !== 1 ? 's' : ''}
              {result.skipped > 0 && ` · ${result.skipped} sin coste (omitidos)`}
            </div>
          )}
        </div>

        <div className="flex gap-2 px-6 py-4 border-t border-gray-100">
          <button onClick={onClose} className="flex-1 border border-gray-200 text-gray-600 rounded-lg py-2 text-sm font-medium hover:bg-gray-50">
            Cerrar
          </button>
          <button
            onClick={handleApply}
            disabled={pending || targetIds.length === 0 || !value}
            className="flex-1 bg-[#1E2B28] text-white rounded-lg py-2 text-sm font-medium hover:bg-[#141F1C] disabled:opacity-50"
          >
            {pending ? 'Aplicando...' : 'Aplicar'}
          </button>
        </div>
      </div>
    </div>
  )
}

// ── Main component ────────────────────────────────────────────────────────────

function CodeModal({ onClose }: { onClose: () => void }) {
  const [code, setCode] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  async function submit(e: React.FormEvent) {
    e.preventDefault()
    if (!code.trim()) return
    setBusy(true)
    setError(null)
    const res = await unlockProducts(code)
    setBusy(false)
    if (res.ok) onClose()
    else { setError(res.error ?? 'Código incorrecto'); setCode('') }
  }

  return (
    <div className="fixed inset-0 z-[80] flex items-center justify-center p-4 bg-black/50" onClick={onClose}>
      <form onSubmit={submit} onClick={e => e.stopPropagation()} className="bg-white rounded-2xl shadow-2xl w-full max-w-sm p-6 space-y-4">
        <div className="flex items-center gap-3">
          <div className="w-11 h-11 rounded-xl bg-amber-50 flex items-center justify-center shrink-0"><Lock className="w-5 h-5 text-amber-700" /></div>
          <div>
            <h2 className="font-bold text-black text-lg leading-tight">Código de acceso</h2>
            <p className="text-sm text-gray-600">Para ver los productos y precios protegidos.</p>
          </div>
        </div>
        <input
          type="password"
          autoFocus
          autoComplete="off"
          value={code}
          onChange={e => setCode(e.target.value)}
          placeholder="Introduce el código"
          className="w-full border border-gray-300 rounded-xl px-4 py-3 text-base focus:outline-none focus:ring-2 focus:ring-[#1E2B28]"
        />
        {error && <p className="text-sm text-red-600 font-medium">{error}</p>}
        <div className="flex gap-2">
          <button type="button" onClick={onClose} className="flex-1 rounded-xl border border-gray-200 text-gray-700 font-medium py-3 hover:bg-gray-50">Cancelar</button>
          <button type="submit" disabled={busy || !code.trim()} className="flex-1 rounded-xl bg-[#1E2B28] text-white font-semibold py-3 hover:bg-[#141F1C] disabled:opacity-50">
            {busy ? 'Comprobando…' : 'Desbloquear'}
          </button>
        </div>
      </form>
    </div>
  )
}

function GateBar({ gate, onUnlock }: { gate: Gate; onUnlock: () => void }) {
  const [busy, setBusy] = useState(false)
  if (!gate.codeConfigured) {
    return (
      <p className="text-xs text-gray-600 flex items-center gap-1.5">
        <Lock className="w-3.5 h-3.5" /> Para proteger categorías con un código, configura <code className="bg-gray-100 px-1 rounded">PRODUCTOS_ACCESS_CODE</code> en el servidor.
      </p>
    )
  }
  if (gate.unlocked) {
    return (
      <div className="flex flex-wrap items-center gap-3 rounded-xl bg-green-50 border border-green-200 px-4 py-3">
        <LockOpen className="w-5 h-5 text-green-700 shrink-0" />
        <p className="flex-1 text-sm text-green-900 min-w-[200px]">Acceso desbloqueado. Usa <strong>Proteger</strong> en una categoría para que pida el código.</p>
        <button
          disabled={busy}
          onClick={async () => { setBusy(true); await lockProducts(); setBusy(false) }}
          className="text-sm font-semibold px-4 py-2 rounded-lg bg-white border border-green-300 text-green-800 hover:bg-green-100 disabled:opacity-50"
        >
          Bloquear de nuevo
        </button>
      </div>
    )
  }
  return (
    <div className="flex flex-wrap items-center gap-3 rounded-xl bg-amber-50 border border-amber-200 px-4 py-3">
      <Lock className="w-5 h-5 text-amber-700 shrink-0" />
      <p className="flex-1 text-sm text-amber-900 min-w-[200px]">
        {gate.locked.length > 0
          ? <>Hay <strong>{gate.locked.length} categoría{gate.locked.length !== 1 ? 's' : ''} protegida{gate.locked.length !== 1 ? 's' : ''}</strong> con código.</>
          : 'Puedes proteger categorías con un código para que no se vean precios.'}
      </p>
      <button onClick={onUnlock} className="text-sm font-semibold px-4 py-2 rounded-lg bg-[#1E2B28] text-white hover:bg-[#141F1C]">
        Introducir código
      </button>
    </div>
  )
}

export function ProductosManager({
  products, categories, restaurants = [], favorites = [], isNave, tanda, gate,
}: {
  tanda?: TandaColumns
  products: Product[]
  categories: Category[]
  restaurants?: Restaurant[]
  favorites?: Favorite[]
  isNave?: boolean
  gate?: Gate
}) {
  const [showCode, setShowCode] = useState(false)
  const [tab, setTab]                 = useState<'productos' | 'buscar' | 'categorias' | 'favoritos'>('productos')
  const [editProduct, setEditProduct] = useState<Product | null>(null)
  const [nuevoDefaultCat, setNuevoDefaultCat] = useState<string | undefined>()
  const [showNuevo, setShowNuevo]     = useState(false)
  const [showBulkPricing, setShowBulkPricing] = useState(false)
  const [search, setSearch]           = useState('')
  const [filterActive, setFilterActive] = useState<'todos' | 'activos' | 'ocultos'>('todos')
  const [selectedCategory, setSelectedCategory] = useState<string | null>(null)

  // Search tab state (independent from Productos tab filters)
  const [buscarQuery, setBuscarQuery]       = useState('')
  const [buscarCategory, setBuscarCategory] = useState<string | null>(null)

  const categoriesById = useMemo(() =>
    Object.fromEntries(categories.map(c => [c.id, c])),
    [categories]
  )

  const productCountByCat = useMemo(() => {
    const counts: Record<string, number> = {}
    for (const p of products) {
      for (const cid of catIdsOf(p)) counts[cid] = (counts[cid] ?? 0) + 1
    }
    return counts
  }, [products])

  const filtered = useMemo(() => products.filter(p => {
    const matchSearch = p.name.toLowerCase().includes(search.toLowerCase()) ||
      (p.description?.toLowerCase().includes(search.toLowerCase()) ?? false)
    if (filterActive === 'activos') return matchSearch && p.is_active
    if (filterActive === 'ocultos') return matchSearch && !p.is_active
    return matchSearch
  }), [products, search, filterActive])

  const pendingProducts = useMemo(() => filtered.filter(p => p.pending_review), [filtered])

  const grouped = useMemo(() => {
    const map: Record<string, Product[]> = {}
    const uncategorized: Product[] = []
    for (const p of filtered) {
      if (p.pending_review) continue
      const ids = catIdsOf(p).filter(id => categoriesById[id])
      if (ids.length > 0) {
        // Un producto multi-categoría se añade a cada una de sus categorías.
        for (const id of ids) {
          if (!map[id]) map[id] = []
          map[id].push(p)
        }
      } else {
        uncategorized.push(p)
      }
    }
    let groups: Array<{ id: string; name: string; color: string | null; products: Product[] }> = categories
      .filter(c => map[c.id]?.length > 0 || !search)
      .map(c => ({ id: c.id, name: c.name, color: c.color, products: map[c.id] ?? [] }))
    if (uncategorized.length > 0) {
      groups.push({ id: '__none__', name: 'Sin categoría', color: '#9CA3AF', products: uncategorized })
    }
    if (selectedCategory) {
      groups = groups.filter(g => g.id === selectedCategory)
    }
    return groups
  }, [filtered, categories, categoriesById, search, selectedCategory])

  const activeCount = products.filter(p => p.is_active).length
  const hiddenCount = products.filter(p => !p.is_active).length

  const [showScrollTop, setShowScrollTop] = useState(false)
  useEffect(() => {
    const onScroll = () => setShowScrollTop((window.scrollY || document.documentElement.scrollTop) > 300)
    onScroll()
    window.addEventListener('scroll', onScroll, { passive: true })
    return () => window.removeEventListener('scroll', onScroll)
  }, [])
  const scrollToTop = useCallback(() => window.scrollTo({ top: 0, behavior: 'smooth' }), [])

  function handleAddProduct(catId: string) {
    setNuevoDefaultCat(catId === '__none__' ? undefined : catId)
    setShowNuevo(true)
  }

  // ── Search tab: flat list filtered by name/description + optional category ──
  const buscarResults = useMemo(() => {
    const q = buscarQuery.trim().toLowerCase()
    return products.filter(p => {
      const matchQuery = !q || p.name.toLowerCase().includes(q) || (p.description?.toLowerCase().includes(q) ?? false)
      const matchCat = !buscarCategory || (buscarCategory === '__none__' ? catIdsOf(p).length === 0 : catIdsOf(p).includes(buscarCategory))
      return matchQuery && matchCat
    })
  }, [products, buscarQuery, buscarCategory])

  const uncategorizedCount = products.filter(p => catIdsOf(p).length === 0).length

  // ── Paginación (10 por página): se dibujan pocas filas, los contadores y las acciones siguen siendo de todo ──
  const flatRows = useMemo(() => grouped.flatMap(g => g.products.map(p => ({ gid: g.id, p }))), [grouped])
  const pagedList = usePaged(flatRows, `${search}|${filterActive}|${selectedCategory ?? ''}`)
  const pageKeys = new Set(pagedList.pageItems.map(r => `${r.gid}:${r.p.id}`))
  const pagedBuscar = usePaged(buscarResults, `${buscarQuery}|${buscarCategory ?? ''}`)

  return (
    <RestaurantsCtx.Provider value={restaurants}>
    <>
      {showCode && <CodeModal onClose={() => setShowCode(false)} />}
      {editProduct && (
        <EditModal
          product={editProduct}
          categories={categories}
          isNave={isNave}
          onClose={() => setEditProduct(null)}
        />
      )}
      {showNuevo && (
        <NuevoModal
          categories={categories}
          defaultCategoryId={nuevoDefaultCat}
          isNave={isNave}
          tanda={tanda}
          onClose={() => { setShowNuevo(false); setNuevoDefaultCat(undefined) }}
        />
      )}
      {showBulkPricing && (
        <BulkPricingModal
          products={products}
          categories={categories}
          onClose={() => setShowBulkPricing(false)}
        />
      )}

      <div className="space-y-4">
        {/* Header */}
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h1 className="text-xl sm:text-2xl font-bold text-black">Gestión de Productos</h1>
            <p className="text-gray-700 mt-0.5 text-sm">{products.length} productos · {categories.length} categorías</p>
          </div>
          <div className="flex items-center gap-2 flex-wrap">
            {isNave && <ProductExportMenu products={products} categories={categories} label="todas las categorías" />}
            {isNave && (
              <button
                onClick={() => setShowBulkPricing(true)}
                className="flex items-center gap-2 border border-[#1E2B28] text-[#1E2B28] text-sm font-medium px-4 py-2.5 rounded-xl hover:bg-green-50 transition-colors"
              >
                <Calculator className="w-4 h-4" /> Precios en masa
              </button>
            )}
            {isNave && (
              <Link
                href="/admin/productos/cambios"
                className="flex items-center gap-2 border border-[#1E2B28] text-[#1E2B28] text-sm font-medium px-4 py-2.5 rounded-xl hover:bg-green-50 transition-colors"
              >
                <History className="w-4 h-4" /> Cambios de coste
              </Link>
            )}
            <button
              onClick={() => { setNuevoDefaultCat(undefined); setShowNuevo(true) }}
              className="flex items-center gap-2 bg-[#1E2B28] text-white text-sm font-medium px-4 py-2.5 rounded-xl hover:bg-[#141F1C] transition-colors"
            >
              <Plus className="w-4 h-4" /> Nuevo producto
            </button>
          </div>
        </div>

        {/* Tabs */}
        <div className="flex gap-1 bg-gray-100 rounded-xl p-1 w-fit max-w-full overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden [&>button]:shrink-0 [&>button]:whitespace-nowrap">
          {([['productos','Productos'],['buscar','Buscar'],['categorias','Categorías'],['favoritos','Favoritos']] as const).map(([k,l]) => (
            <button key={k} onClick={() => setTab(k)}
              className={`px-4 py-2 rounded-lg text-sm font-medium transition-colors flex items-center gap-1.5 ${
                tab === k ? 'bg-white text-black shadow-sm' : 'text-gray-700 hover:text-gray-700'
              }`}>
              {k === 'buscar' && <Search className="w-3.5 h-3.5" />}
              {k === 'favoritos' && <Star className="w-3.5 h-3.5" />}
              {l}
            </button>
          ))}
        </div>

        {/* ── Productos tab ─────────────────────────────────────────────── */}
        {tab === 'productos' && (
          <>
            {isNave && (
              <div className="flex items-center gap-2 px-3 py-2 bg-amber-50 border border-amber-200 rounded-xl text-xs text-amber-700">
                <Euro className="w-3.5 h-3.5 shrink-0" />
                <span>Vista nave: Coste · Margen · Precio sin IVA · <strong>Precio final con IVA</strong> (lo que ven los restaurantes)</span>
              </div>
            )}

            <div className="flex flex-wrap gap-2 items-center">
              {[
                { key: 'todos',   label: `Todos (${products.length})` },
                { key: 'activos', label: `Visibles (${activeCount})` },
                { key: 'ocultos', label: `Ocultos (${hiddenCount})` },
              ].map(f => (
                <button key={f.key} onClick={() => setFilterActive(f.key as typeof filterActive)}
                  className={`px-3 py-1.5 rounded-lg text-sm font-medium transition-colors ${
                    filterActive === f.key
                      ? 'bg-[#1E2B28] text-white'
                      : 'bg-white border border-gray-200 text-gray-600 hover:border-[#1E2B28]'
                  }`}>
                  {f.label}
                </button>
              ))}
              <input type="text" placeholder="Buscar producto..." value={search}
                onChange={e => setSearch(e.target.value)}
                className="ml-auto border border-gray-200 rounded-lg px-3 py-1.5 text-sm focus:outline-none focus:ring-2 focus:ring-[#1E2B28] w-48" />
            </div>

            {categories.length > 0 && (
              <div className="flex flex-wrap gap-1.5">
                {selectedCategory && (
                  <button
                    onClick={() => setSelectedCategory(null)}
                    className="flex items-center gap-1 px-2.5 py-1 rounded-full text-xs font-medium bg-[#1E2B28] text-white transition-colors"
                  >
                    <X className="w-3 h-3" /> Quitar filtro
                  </button>
                )}
                {categories.map(c => {
                  const count = productCountByCat[c.id] ?? 0
                  if (count === 0) return null
                  const isSelected = selectedCategory === c.id
                  return (
                    <button key={c.id}
                      onClick={() => setSelectedCategory(isSelected ? null : c.id)}
                      className={`flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-medium border transition-colors ${
                        isSelected
                          ? 'border-transparent bg-[#1E2B28] text-white'
                          : 'border-gray-200 hover:border-gray-300 bg-white text-black'
                      }`}
                      style={!isSelected ? { borderLeftColor: catColor(c.color), borderLeftWidth: 3 } : undefined}
                    >
                      {c.name}
                      <span className={`px-1.5 py-0.5 rounded-full ${isSelected ? 'bg-white/20 text-white' : 'bg-gray-100 text-gray-700'}`}>{count}</span>
                    </button>
                  )
                })}
              </div>
            )}

            {pendingProducts.length > 0 && (
              <div className="bg-amber-50 border-2 border-dashed border-amber-300 rounded-xl overflow-hidden">
                <div className="px-4 py-3 flex items-center gap-2 border-b border-amber-200 bg-amber-100/50">
                  <Sparkles className="w-4 h-4 text-amber-600 shrink-0" />
                  <span className="font-semibold text-amber-800 text-sm flex-1">Nuevos · pendientes de coste y margen</span>
                  <span className="text-xs text-amber-600 bg-white px-2 py-0.5 rounded-full">{pendingProducts.length}</span>
                </div>
                <p className="text-xs text-amber-700 px-4 pt-2">
                  Recién creados. Quedan aquí arriba hasta que alguien les pone coste y margen — luego se categorizan automáticamente.
                </p>
                <ProductsTable products={pendingProducts} categories={categories} isNave={isNave} onEdit={setEditProduct} showApprove />
              </div>
            )}

            {gate && <GateBar gate={gate} onUnlock={() => setShowCode(true)} />}

            <div className="space-y-3">
              <PagerTop {...pagedList} />
              {grouped.map(g => {
                const pageProducts = g.products.filter(p => pageKeys.has(`${g.id}:${p.id}`))
                if (g.products.length > 0 && pageProducts.length === 0) return null // sin filas en esta página
                return (
                <CategorySection
                  key={g.id}
                  categoryId={g.id}
                  name={g.name}
                  color={g.color}
                  products={g.products}
                  pageProducts={pageProducts}
                  categories={categories}
                  isNave={isNave}
                  onEdit={setEditProduct}
                  onAddProduct={handleAddProduct}
                  canProtect={!!gate?.unlocked}
                  isProtected={!!categoriesById[g.id]?.is_protected}
                />
                )
              })}
              <Pager {...pagedList} noun="productos" />
              {gate && !gate.unlocked && !search && !selectedCategory && gate.locked.map(c => (
                <button
                  key={c.id}
                  onClick={() => setShowCode(true)}
                  className="w-full flex items-center gap-3 px-4 py-3.5 rounded-xl bg-white border border-dashed border-amber-300 hover:bg-amber-50 transition-colors text-left"
                >
                  <ColorDot color={c.color} />
                  <span className="font-semibold text-black flex-1">{c.name}</span>
                  <span className="text-xs text-gray-600">{c.count} producto{c.count !== 1 ? 's' : ''}</span>
                  <span className="flex items-center gap-1.5 text-xs font-semibold text-amber-800 bg-amber-50 border border-amber-200 px-3 py-1.5 rounded-lg"><Lock className="w-3.5 h-3.5" />Protegida · introducir código</span>
                </button>
              ))}
              {grouped.length === 0 && (
                <div className="text-center py-16 text-gray-600 bg-white rounded-xl border border-gray-100">
                  <Package className="w-10 h-10 mx-auto mb-3 text-gray-200" />
                  <p>No hay productos que coincidan</p>
                </div>
              )}
            </div>

            <p className="text-xs text-gray-600">
              Los productos <strong>Ocultos</strong> no aparecen en el catálogo de restaurantes, pero su historial de inventario se conserva.
            </p>
          </>
        )}

        {/* ── Buscar tab ────────────────────────────────────────────────── */}
        {tab === 'buscar' && (
          <div className="space-y-4">
            <div className="relative">
              <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-gray-700" />
              <input
                type="text"
                autoFocus
                placeholder="Buscar producto por nombre o descripción..."
                value={buscarQuery}
                onChange={e => setBuscarQuery(e.target.value)}
                className="w-full border border-gray-200 rounded-xl pl-10 pr-3 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-[#1E2B28]"
              />
            </div>

            <div>
              <p className="text-xs text-gray-600 font-medium mb-2">Filtrar por categoría</p>
              <div className="flex flex-wrap gap-1.5">
                <button
                  onClick={() => setBuscarCategory(null)}
                  className={`flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs font-medium border transition-colors ${
                    buscarCategory === null
                      ? 'border-transparent bg-[#1E2B28] text-white'
                      : 'border-gray-200 hover:border-gray-300 bg-white text-black'
                  }`}
                >
                  Todas
                  <span className={`px-1.5 py-0.5 rounded-full ${buscarCategory === null ? 'bg-white/20 text-white' : 'bg-gray-100 text-gray-700'}`}>{products.length}</span>
                </button>
                {categories.map(c => {
                  const count = productCountByCat[c.id] ?? 0
                  if (count === 0) return null
                  const isSelected = buscarCategory === c.id
                  return (
                    <button key={c.id}
                      onClick={() => setBuscarCategory(isSelected ? null : c.id)}
                      className={`flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs font-medium border transition-colors ${
                        isSelected
                          ? 'border-transparent bg-[#1E2B28] text-white'
                          : 'border-gray-200 hover:border-gray-300 bg-white text-black'
                      }`}
                      style={!isSelected ? { borderLeftColor: catColor(c.color), borderLeftWidth: 3 } : undefined}
                    >
                      <ColorDot color={isSelected ? '#ffffff' : c.color} />
                      {c.name}
                      <span className={`px-1.5 py-0.5 rounded-full ${isSelected ? 'bg-white/20 text-white' : 'bg-gray-100 text-gray-700'}`}>{count}</span>
                    </button>
                  )
                })}
                {uncategorizedCount > 0 && (
                  <button
                    onClick={() => setBuscarCategory(buscarCategory === '__none__' ? null : '__none__')}
                    className={`flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs font-medium border transition-colors ${
                      buscarCategory === '__none__'
                        ? 'border-transparent bg-[#1E2B28] text-white'
                        : 'border-gray-200 hover:border-gray-300 bg-white text-black'
                    }`}
                  >
                    Sin categoría
                    <span className={`px-1.5 py-0.5 rounded-full ${buscarCategory === '__none__' ? 'bg-white/20 text-white' : 'bg-gray-100 text-gray-700'}`}>{uncategorizedCount}</span>
                  </button>
                )}
              </div>
            </div>

            <div className="flex items-center justify-between">
              <p className="text-sm text-gray-700">{buscarResults.length} producto{buscarResults.length !== 1 ? 's' : ''} encontrado{buscarResults.length !== 1 ? 's' : ''}</p>
              {(buscarQuery || buscarCategory) && (
                <button
                  onClick={() => { setBuscarQuery(''); setBuscarCategory(null) }}
                  className="text-xs text-gray-600 hover:text-[#1E2B28] flex items-center gap-1"
                >
                  <X className="w-3 h-3" /> Limpiar filtros
                </button>
              )}
            </div>

            {buscarResults.length > 0 ? (
              <div className="bg-white rounded-xl border border-gray-100 overflow-hidden">
                <>
                  <PagerTop {...pagedBuscar} className="px-4 pt-3" />
                  <ProductsTable products={pagedBuscar.pageItems} categories={categories} isNave={isNave} onEdit={setEditProduct} />
                  <Pager {...pagedBuscar} noun="productos" className="px-4 pb-3" />
                </>
              </div>
            ) : (
              <div className="text-center py-16 text-gray-600 bg-white rounded-xl border border-gray-100">
                <Search className="w-10 h-10 mx-auto mb-3 text-gray-200" />
                <p>No hay productos que coincidan con la búsqueda</p>
              </div>
            )}
          </div>
        )}

        {/* ── Categorías tab ─────────────────────────────────────────────── */}
        {tab === 'categorias' && (
          <CategoriasManager categories={categories} productCountByCat={productCountByCat} lockedIds={new Set((gate && !gate.unlocked ? gate.locked : []).map(c => c.id))} onUnlock={() => setShowCode(true)} />
        )}

        {tab === 'favoritos' && (
          <FavoritosManager products={products} categories={categories} restaurants={restaurants} favorites={favorites} />
        )}
      </div>

      {showScrollTop && (
        <button
          onClick={scrollToTop}
          aria-label="Volver arriba"
          title="Volver arriba"
          className="fixed bottom-6 right-4 md:right-6 z-40 w-11 h-11 rounded-full bg-[#1E2B28] text-white shadow-lg flex items-center justify-center active:scale-95 transition-all hover:bg-[#2a3d39]"
        >
          <ArrowUp className="w-5 h-5" />
        </button>
      )}
    </>
    </RestaurantsCtx.Provider>
  )
}
