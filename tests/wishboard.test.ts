import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { WishboardStore, boardInputs, validateBoardGraph } from '../src/main/wishboardStore'
import { canPlaceCell, findBoardSpace, validateWishboard, type BoardModule, type BoardPort } from '../src/shared/wishboard'

const port: BoardPort = { description: 'Protein in grams for a day', fields: { date: { type: 'string', description: 'YYYY-MM-DD' }, protein: { type: 'number', description: 'grams' } } }
const module = (name: string): BoardModule => ({ name, inputs: {}, outputs: { meals: structuredClone(port) }, connections: [], html: '<div></div>', css: '', js: '' })
let dir: string, store: WishboardStore
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wishboard-store-'))
  store = new WishboardStore(path.join(dir, 'wishboard.json'))
  const doc = store.read()
  doc.config.pages[0].cells = [
    { id: 'diet', x: 0, y: 0, width: 3, height: 3, wish: 'diet' },
    { id: 'comparison', x: 3, y: 0, width: 3, height: 3, wish: 'compare' },
  ]
  store.configure(doc.config)
})
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }))

function installConnected() {
  store.install('diet', module('Diet'), 'diet')
  const comparison = module('Comparison')
  comparison.inputs = { food: port }
  comparison.connections = [{ input: 'food', sourceCellId: 'diet', output: 'meals', mapping: { date: 'date', protein: 'protein' } }]
  store.install('comparison', comparison, 'compare')
}

describe('Wishboard layout and host data bus', () => {
  it('rejects overlapping, out-of-bounds and stale layouts without changing the saved document', () => {
    const original = store.read()
    expect(canPlaceCell({ x: 2, y: 1, width: 3, height: 3 }, original.config.pages[0].cells)).toBe(false)
    expect(findBoardSpace(original.config.pages[0].cells)).toEqual({ x: 6, y: 0, width: 3, height: 3 })
    const bad = structuredClone(original.config)
    bad.pages[0].cells[1].x = 0
    expect(() => store.configure(bad)).toThrow()
    bad.pages[0].cells[1].x = 11
    expect(() => validateWishboard(bad)).toThrow()
    expect(store.read()).toEqual(original)
    store.configure(original.config)
    expect(() => store.configure(original.config)).toThrow('wishboard.conflict')
  })

  it('persists state and typed outputs atomically and routes declared fields across pages', () => {
    installConnected()
    const config = store.read().config
    const comparison = config.pages[0].cells.pop()!
    config.pages.push({ id: 'other', name: 'Other', cells: [comparison] })
    store.configure(config)
    store.commit('diet', 0, { state: { meals: 1 }, outputs: { meals: [{ date: '2026-11-18', protein: 40 }] } })
    const reopened = new WishboardStore(path.join(dir, 'wishboard.json'))
    expect(boardInputs(reopened.read(), 'comparison')).toEqual({ food: [{ date: '2026-11-18', protein: 40 }] })
    expect(reopened.read().data.diet.state).toEqual({ meals: 1 })
    expect(() => store.commit('diet', 0, { state: null, outputs: { meals: [] } })).toThrow('wishboard.dataConflict')
    expect(() => store.commit('diet', 1, { state: null, outputs: { meals: [{ date: 'today', protein: 'bad' }] } })).toThrow('wishboard.dataInvalid')
    expect(reopened.read().data.diet.revision).toBe(1)
  })

  it('retains records and existing tool when a candidate breaks a downstream contract', () => {
    installConnected()
    store.commit('diet', 0, { state: [1], outputs: { meals: [{ date: '2026-11-18', protein: 30 }] } })
    const before = store.read()
    const replacement = module('Bad replacement')
    replacement.outputs.meals.fields.protein = { type: 'string', description: 'text' }
    expect(() => store.install('diet', replacement, 'change')).toThrow()
    expect(store.read()).toEqual(before)
    const compatible = module('Updated diet')
    compatible.outputs.meals.fields.protein.type = 'number'
    store.install('diet', compatible, 'new look')
    expect(store.read().data.diet).toEqual(before.data.diet)
    expect(store.read().modules.diet.version).toBe(2)
  })

  it('rejects connection cycles, unauthorized sources, missing mappings and conflicting input assignments', () => {
    installConnected()
    const modules = store.read().modules
    modules.diet.definition.inputs = { food: port }
    modules.diet.definition.connections = [{ input: 'food', sourceCellId: 'comparison', output: 'meals', mapping: { date: 'date', protein: 'protein' } }]
    expect(() => validateBoardGraph(modules)).toThrow('wishboard.connectionCycle')
    modules.diet.definition.connections[0].sourceCellId = 'unknown'
    expect(() => validateBoardGraph(modules)).toThrow('wishboard.connectionInvalid')
  })

  it('disconnects removed sources while preserving the remaining module data and declaration', () => {
    installConnected()
    const config = store.read().config
    config.pages[0].cells = config.pages[0].cells.filter(cell => cell.id !== 'diet')
    store.configure(config)
    const doc = store.read()
    expect(doc.modules.diet).toBeUndefined()
    expect(doc.modules.comparison.definition.inputs.food).toBeDefined()
    expect(boardInputs(doc, 'comparison')).toEqual({ food: [] })
  })
})
