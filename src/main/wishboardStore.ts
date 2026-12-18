import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import {
  validateWishboard, type WishboardConfig, type BoardModule, type BoardPort,
  type BoardData, type BoardRow, type BoardModuleInfo,
} from '../shared/wishboard'

export interface StoredBoardModule { definition: BoardModule; version: number }
export interface BoardDocument {
  config: WishboardConfig
  modules: Record<string, StoredBoardModule>
  data: Record<string, BoardData>
}

function boundedJson(value: unknown, bytes = 2_000_000): void {
  if (value === undefined || Buffer.byteLength(JSON.stringify(value)) > bytes) throw new Error('wishboard.dataInvalid')
}
const identifier = (value: string) => /^[a-zA-Z][a-zA-Z0-9_]{0,63}$/.test(value)

function validatePorts(ports: Record<string, BoardPort>): void {
  if (!ports || Array.isArray(ports) || typeof ports !== 'object' || Object.keys(ports).length > 12) throw new Error('wishboard.contractInvalid')
  for (const [name, port] of Object.entries(ports)) {
    if (!identifier(name) || !port || typeof port.description !== 'string' || port.description.length > 1000 ||
      !port.fields || typeof port.fields !== 'object' || Array.isArray(port.fields) ||
      !Object.keys(port.fields).length || Object.keys(port.fields).length > 30) throw new Error('wishboard.contractInvalid')
    for (const [key, field] of Object.entries(port.fields)) {
      if (!identifier(key) || !field || !['string', 'number', 'boolean'].includes(field.type) ||
        typeof field.description !== 'string' || field.description.length > 1000) throw new Error('wishboard.contractInvalid')
    }
  }
}

export function validateBoardModule(definition: BoardModule): void {
  boundedJson(definition, 500_000)
  if (!definition || typeof definition.name !== 'string' || !definition.name.trim() || definition.name.length > 100 ||
    !['html', 'css', 'js'].every(key => typeof definition[key as 'html'] === 'string') ||
    !Array.isArray(definition.connections) || definition.connections.length > 12) throw new Error('wishboard.contractInvalid')
  validatePorts(definition.inputs)
  validatePorts(definition.outputs)
}

export function validateBoardData(definition: BoardModule, value: unknown): asserts value is Omit<BoardData, 'revision'> {
  boundedJson(value)
  const data = value as BoardData
  if (!data || data.state === undefined || !data.outputs || typeof data.outputs !== 'object' || Array.isArray(data.outputs)) throw new Error('wishboard.dataInvalid')
  for (const [name, rows] of Object.entries(data.outputs)) {
    const port = definition.outputs[name]
    if (!port || !Array.isArray(rows) || rows.length > 10_000) throw new Error('wishboard.dataInvalid')
    for (const row of rows) {
      if (!row || Array.isArray(row) || typeof row !== 'object' ||
        Object.keys(row).length !== Object.keys(port.fields).length) throw new Error('wishboard.dataInvalid')
      for (const [key, field] of Object.entries(port.fields)) {
        if (!Object.hasOwn(row, key) || typeof row[key] !== field.type ||
          (typeof row[key] === 'number' && !Number.isFinite(row[key]))) throw new Error('wishboard.dataInvalid')
      }
    }
  }
  if (Object.keys(data.outputs).length !== Object.keys(definition.outputs).length) throw new Error('wishboard.dataInvalid')
}

/** Also protects existing consumers when a producer is rebuilt. */
export function validateBoardGraph(modules: Record<string, StoredBoardModule>): void {
  const edges = new Map<string, string[]>()
  for (const [id, { definition }] of Object.entries(modules)) {
    validateBoardModule(definition)
    const inputs = new Set<string>()
    for (const connection of definition.connections) {
      if (!connection || typeof connection.sourceCellId !== 'string' || !identifier(connection.input) ||
        !identifier(connection.output) || inputs.has(connection.input) ||
        !connection.mapping || typeof connection.mapping !== 'object' || Array.isArray(connection.mapping)) throw new Error('wishboard.connectionInvalid')
      inputs.add(connection.input)
      const target = definition.inputs[connection.input]
      const source = modules[connection.sourceCellId]?.definition.outputs[connection.output]
      if (!target || !source || Object.keys(connection.mapping).length !== Object.keys(target.fields).length) throw new Error('wishboard.connectionInvalid')
      for (const [field, spec] of Object.entries(target.fields)) {
        const from = connection.mapping[field]
        if (typeof from !== 'string' || !Object.hasOwn(source.fields, from) ||
          source.fields[from].type !== spec.type) throw new Error('wishboard.connectionInvalid')
      }
      edges.set(id, [...(edges.get(id) ?? []), connection.sourceCellId])
    }
  }
  const visiting = new Set<string>(), visited = new Set<string>()
  function visit(id: string): void {
    if (visiting.has(id)) throw new Error('wishboard.connectionCycle')
    if (visited.has(id)) return
    visiting.add(id)
    for (const dependency of edges.get(id) ?? []) visit(dependency)
    visiting.delete(id)
    visited.add(id)
  }
  for (const id of Object.keys(modules)) visit(id)
}

export function boardInputs(doc: BoardDocument, id: string): Record<string, BoardRow[]> {
  const definition = doc.modules[id]?.definition
  if (!definition) throw new Error('wishboard.moduleMissing')
  const inputs: Record<string, BoardRow[]> = Object.fromEntries(Object.keys(definition.inputs).map(key => [key, []]))
  for (const connection of definition.connections) {
    inputs[connection.input] = (doc.data[connection.sourceCellId]?.outputs[connection.output] ?? []).map(row =>
      Object.fromEntries(Object.entries(connection.mapping).map(([to, from]) => [to, row[from]])))
  }
  return inputs
}

export function boardCandidateData(definition: BoardModule, previous?: BoardData): BoardData {
  const data: BoardData = {
    state: previous?.state ?? null,
    revision: previous?.revision ?? 0,
    outputs: Object.fromEntries(Object.keys(definition.outputs).map(key => [key, previous?.outputs[key] ?? []])),
  }
  if (previous && Object.keys(previous.outputs).some(key => !Object.hasOwn(definition.outputs, key))) throw new Error('wishboard.contractChanged')
  validateBoardData(definition, data)
  return data
}

export class WishboardStore {
  constructor(private readonly file: string) {}

  read(): BoardDocument {
    if (!fs.existsSync(this.file)) {
      return {
        config: { version: 1, revision: 0, active: 'home', pages: [{ id: 'home', name: 'Wishboard', cells: [] }] },
        modules: {}, data: {},
      }
    }
    const value = JSON.parse(fs.readFileSync(this.file, 'utf8')) as BoardDocument
    validateWishboard(value.config)
    validateBoardGraph(value.modules)
    return value
  }

  private write(doc: BoardDocument): void {
    fs.mkdirSync(path.dirname(this.file), { recursive: true })
    const temporary = this.file + '.' + randomUUID() + '.tmp'
    try {
      fs.writeFileSync(temporary, JSON.stringify(doc), 'utf8')
      fs.renameSync(temporary, this.file)
    } finally {
      fs.rmSync(temporary, { force: true })
    }
  }

  configure(value: unknown): BoardDocument {
    validateWishboard(value)
    const doc = this.read()
    if (value.revision !== doc.config.revision) throw new Error('wishboard.conflict')
    const ids = new Set(value.pages.flatMap(page => page.cells.map(cell => cell.id)))
    for (const id of Object.keys(doc.modules)) {
      if (!ids.has(id)) { delete doc.modules[id]; delete doc.data[id] }
    }
    for (const module of Object.values(doc.modules)) {
      module.definition.connections = module.definition.connections.filter(connection => ids.has(connection.sourceCellId))
    }
    doc.config = { ...value, revision: value.revision + 1 }
    this.write(doc)
    return doc
  }

  install(cellId: string, definition: BoardModule, wish: string): BoardDocument {
    const doc = this.read()
    const cell = doc.config.pages.flatMap(page => page.cells).find(cell => cell.id === cellId)
    if (!cell) throw new Error('wishboard.cellMissing')
    const previous = doc.modules[cellId]
    doc.modules[cellId] = { definition, version: (previous?.version ?? 0) + 1 }
    validateBoardGraph(doc.modules)
    doc.data[cellId] = boardCandidateData(definition, doc.data[cellId])
    cell.wish = wish
    doc.config.revision++
    this.write(doc)
    return doc
  }

  commit(cellId: string, expectedRevision: unknown, value: unknown): BoardDocument {
    const doc = this.read()
    const module = doc.modules[cellId]
    if (!module) throw new Error('wishboard.moduleMissing')
    const data = doc.data[cellId]
    if (expectedRevision !== data.revision) throw new Error('wishboard.dataConflict')
    validateBoardData(module.definition, value)
    if (JSON.stringify({ state: data.state, outputs: data.outputs }) === JSON.stringify(value)) return doc
    doc.data[cellId] = { state: value.state, outputs: value.outputs, revision: data.revision + 1 }
    this.write(doc)
    return doc
  }

  info(doc = this.read()): Record<string, BoardModuleInfo> {
    return Object.fromEntries(Object.entries(doc.modules).map(([id, module]) => [id, {
      name: module.definition.name, inputs: module.definition.inputs, outputs: module.definition.outputs,
      connections: module.definition.connections, version: module.version,
      rows: Object.fromEntries(Object.entries(doc.data[id]?.outputs ?? {}).map(([name, rows]) => [name, rows.length])),
    }]))
  }
}
