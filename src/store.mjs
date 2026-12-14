import { DatabaseSync } from 'node:sqlite';
import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';

export const BRANDS = [
  { id: 'northstar', name: 'Northstar', category: 'Home & living', color: '#426d62', initials: 'N' },
  { id: 'atelier', name: 'Atelier', category: 'Apparel', color: '#c67a48', initials: 'A' },
  { id: 'fieldwork', name: 'Fieldwork', category: 'Outdoor', color: '#657aa2', initials: 'F' },
];
export const CUSTOMER_SYSTEM = { id: 'custom', name: 'Custom customer events', tables: ['customers'] };
export function customerPayload(input, { customerEvent = true } = {}) {
  if (!object(input) || (customerEvent ? input.table !== 'customers' : typeof input.table !== 'string' || !/^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(input.table)) || typeof input.idField !== 'string' || !/^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(input.idField) || !object(input.data)) throw new AppError('Customer events require table customers, idField and a data object.');
  if (Object.keys(input.data).some(k => !/^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(k) || ['constructor','prototype','__proto__','password','authorization'].includes(k.toLowerCase()))) throw new AppError('Use safe customer field names without credentials.');
  const key = input.data[input.idField];
  if (!(typeof key === 'string' && key.length > 0 && key.length <= 100 || Number.isSafeInteger(key))) throw new AppError('Customer identifier must be a nonempty string or safe integer.');
  rejectCredentials(input.data);
  if (JSON.stringify(input.data).length > 64000) throw new AppError('Customer data exceeds 64000 characters.');
  return JSON.parse(JSON.stringify({ table: input.table, idField: input.idField, data: input.data }));
}
// Credentials belong exclusively to server-side environment bindings.
export function rejectCredentials(value, env = process.env) {
  const username = env.N8N_BASIC_USERNAME, password = env.N8N_BASIC_PASSWORD;
  const secrets = [password, username && password ? Buffer.from(`${username}:${password}`).toString('base64') : null].filter(Boolean);
  const visit = item => {
    // Usernames can also be public URL/account names. Match them as complete
    // values, while still rejecting passwords and encoded auth within strings.
    // Inspect values rather than JSON keys, punctuation or boolean literals.
    if (typeof item === 'string' && (username && item === username || secrets.some(secret => item.includes(secret))))
      throw new AppError('Server credentials cannot be stored in application data.');
    if (!item || typeof item !== 'object') return;
    for (const [key, child] of Object.entries(item)) {
      if (/^(password|authorization|username|headers|basicAuth)$/i.test(key)) throw new AppError('Use server credential references; credentials and authentication headers cannot be stored.');
      visit(child);
    }
  };
  visit(value);
}
export const SYSTEMS = [
  { id: 'erp', name: 'ERP', tables: ['orders', 'quotes'] },
  { id: 'ecommerce', name: 'E-commerce platform', tables: ['orders', 'carts', 'quote_requests'] },
  { id: 'cpq', name: 'CPQ', tables: ['quote_requests'] },
];
const DEFAULT_RULES = [
  { systemId: 'ecommerce', table: 'quote_requests', enabled: true },
  { systemId: 'erp', table: 'orders', enabled: true },
  { systemId: 'ecommerce', table: 'orders', enabled: false },
  { systemId: 'ecommerce', table: 'carts', enabled: true },
  { systemId: 'cpq', table: 'quote_requests', enabled: true },
  { systemId: 'erp', table: 'quotes', enabled: true },
];
export class AppError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const id = (value, field) => {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9_.:-]{1,100}$/.test(value))
    throw new AppError(`${field} must contain 1–100 letters, numbers, dots, colons, underscores or hyphens.`);
  return value;
};
function timestamp(value, field = 'occurredAt') {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d{2}:\d{2})$/.test(value) || !Number.isFinite(Date.parse(value)))
    throw new AppError(`${field} must be an ISO timestamp with a timezone.`);
  if (Date.parse(value) > Date.now() + 300_000) throw new AppError(`${field} cannot be more than five minutes in the future.`);
  return new Date(value).toISOString();
}
function channel(systemId, table) {
  if (!SYSTEMS.some(system => system.id === systemId && system.tables.includes(table)))
    throw new AppError('Unknown system of record or unsupported source table.');
}
function brand(brandId) {
  if (!BRANDS.some(b => b.id === brandId)) throw new AppError('Unknown brandId.');
}
function money(amountCents, currency) {
  if (!Number.isSafeInteger(amountCents) || amountCents <= 0 || amountCents > 100_000_000)
    throw new AppError('amountCents must be a positive integer, at most 100,000,000.');
  if (currency !== 'EUR') throw new AppError('This demo supports EUR only; mixed currencies cannot be aggregated.');
}
function record(table, data, time) {
  if (!object(data)) throw new AppError('CDC record images must be objects.');
  money(data.amountCents, data.currency);
  if (table === 'quote_requests' || table === 'quotes') {
    const { amountCents, currency, status, origin } = data;
    if (typeof data.customerId !== 'string' || !data.customerId.trim() || data.customerId.length > 100)
      throw new AppError('Choose a customer.');
    const common = { cpqReference: id(data.cpqReference, 'cpqReference'), customerId: data.customerId, amountCents, currency, status };
    if (table === 'quote_requests') {
      if (!['manager_pending', 'sales_pending', 'approved', 'rejected'].includes(status))
        throw new AppError('Invalid approval status.');
      if (origin === 'cpq') {
        if (data.cartId != null) throw new AppError('CPQ requests cannot reference a cart.');
        return { ...common, requestId: id(data.requestId, 'requestId'), origin };
      }
      if (origin !== 'ecommerce' || data.pricingValidated !== true)
        throw new AppError('Requests require e-commerce submission after CPQ pricing validation.');
      return { ...common, requestId: id(data.requestId, 'requestId'), cartId: id(data.cartId, 'cartId'), origin, pricingValidated: true };
    }
    if (!['pending_order', 'converted', 'expired'].includes(status)) throw new AppError('Invalid quote status.');
    const quote = { ...common, quoteId: id(data.quoteId, 'quoteId'), origin };
    if (origin === 'cpq') return { ...quote, requestId: id(data.requestId, 'requestId') };
    if (origin === 'sales_agent') {
      if (typeof data.salesAgent !== 'string' || !data.salesAgent.trim() || data.salesAgent.length > 100 || data.requestId)
        throw new AppError('Direct ERP quotes require a sales agent and cannot link a request.');
      return { ...quote, salesAgent: data.salesAgent.trim() };
    }
    if (origin !== 'ecommerce' || data.pricingValidated !== true || data.salesAgent)
      throw new AppError('E-commerce quotes require CPQ pricing validation and a customer creator.');
    return { ...quote, pricingValidated: true, ...(data.requestId ? { requestId: id(data.requestId, 'requestId') } : {}) };
  }
  if (table === 'orders') {
    if (!['placed', 'cancelled'].includes(data.status)) throw new AppError('Order status must be placed or cancelled.');
    const result = { orderId: id(data.orderId, 'orderId'), amountCents: data.amountCents, currency: 'EUR', status: data.status, placedAt: timestamp(data.placedAt ?? time, 'placedAt') };
    if (data.cartId !== undefined && data.cartId !== '') result.cartId = id(data.cartId, 'cartId');
    if (data.cpqReference != null) result.cpqReference = id(data.cpqReference, 'cpqReference');
    return result;
  }
  if (!['active', 'abandoned', 'converted'].includes(data.status)) throw new AppError('Cart status must be active, abandoned or converted.');
  return { cartId: id(data.cartId, 'cartId'), amountCents: data.amountCents, currency: 'EUR', status: data.status,
    abandonedAt: data.abandonedAt ? timestamp(data.abandonedAt, 'abandonedAt') : data.status === 'abandoned' ? time : null,
    nudgedAt: data.nudgedAt ? timestamp(data.nudgedAt, 'nudgedAt') : null };
}
const keys = { orders: 'orderId', carts: 'cartId', quote_requests: 'requestId', quotes: 'quoteId' };
const recordId = (table, data) => data[keys[table]];
function validateCDC(input) {
  if (!object(input)) throw new AppError('A CDC event object is required.');
  const systemId = input.systemId ?? input.source?.systemId;
  const table = input.table ?? input.source?.table;
  channel(systemId, table); brand(input.brandId);
  const occurredAt = timestamp(input.occurredAt);
  if (!['c', 'u', 'd'].includes(input.op)) throw new AppError('CDC op must be c (create), u (update) or d (delete).');
  if (input.op === 'c' && input.before !== null) throw new AppError('Create requires before: null.');
  if (input.op === 'd' && input.after !== null) throw new AppError('Delete requires after: null.');
  const before = input.op === 'c' ? null : record(table, input.before, occurredAt);
  const after = input.op === 'd' ? null : record(table, input.after, occurredAt);
  if (before && after && recordId(table, before) !== recordId(table, after)) throw new AppError('An update cannot change the record ID.');
  return { eventId: id(input.eventId, 'eventId'), occurredAt, systemId, table, op: input.op, brandId: input.brandId, before, after };
}

// The original normalized-event API remains supported; it is adapted into CDC.
export function validateEvent(input) {
  if (!object(input)) throw new AppError('An event object is required.');
  const { eventId, type, brandId, source, payload } = input;
  id(eventId, 'eventId'); brand(brandId);
  if (!['order.placed', 'cart.abandoned', 'cart.nudge_requested'].includes(type)) throw new AppError('Unsupported event type.');
  if (typeof source !== 'string' || !/^[a-zA-Z0-9_.:-]{1,80}$/.test(source)) throw new AppError('A valid source is required.');
  if (!object(payload)) throw new AppError('An event payload is required.');
  const cleaned = {};
  if (type === 'order.placed') cleaned.orderId = id(payload.orderId, 'orderId');
  if (type !== 'order.placed' || payload.cartId !== undefined) cleaned.cartId = id(payload.cartId, 'cartId');
  if (type !== 'cart.nudge_requested') { money(payload.amountCents, payload.currency); cleaned.amountCents = payload.amountCents; cleaned.currency = 'EUR'; }
  return { eventId, type, occurredAt: timestamp(input.occurredAt), brandId, source, payload: cleaned };
}

export class CommerceStore {
  constructor(filename = ':memory:', { seed = true } = {}) {
    this.db = new DatabaseSync(filename);
    this.hub = new EventEmitter(); this.hub.setMaxListeners(0);
    this.db.exec(`
      PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS cdc_events (
        sequence INTEGER PRIMARY KEY AUTOINCREMENT, event_id TEXT UNIQUE NOT NULL,
        occurred_at TEXT NOT NULL, received_at TEXT NOT NULL, system_id TEXT NOT NULL,
        entity_table TEXT NOT NULL, brand_id TEXT NOT NULL, record_id TEXT NOT NULL,
        op TEXT NOT NULL, before_json TEXT, after_json TEXT, capture_mode TEXT NOT NULL, legacy_json TEXT
      );
      CREATE TABLE IF NOT EXISTS cdc_records (
        system_id TEXT NOT NULL, entity_table TEXT NOT NULL, brand_id TEXT NOT NULL,
        record_id TEXT NOT NULL, data_json TEXT, occurred_at TEXT NOT NULL, sequence INTEGER NOT NULL,
        PRIMARY KEY (system_id, entity_table, brand_id, record_id)
      );
      CREATE TABLE IF NOT EXISTS subscriptions (
        system_id TEXT NOT NULL, entity_table TEXT NOT NULL, enabled INTEGER NOT NULL,
        PRIMARY KEY (system_id, entity_table)
      );
      CREATE INDEX IF NOT EXISTS cdc_record_history ON cdc_events(system_id,entity_table,brand_id,record_id,sequence);
      INSERT OR IGNORE INTO metadata (key,value) VALUES ('cdc_revision','0');
    `);
    for (const rule of DEFAULT_RULES) this.db.prepare('INSERT OR IGNORE INTO subscriptions VALUES (?,?,?)').run(rule.systemId, rule.table, Number(rule.enabled));
    this.migrateLegacy();
    this.backfillQuoteReferences();
    if (seed && !this.db.prepare("SELECT value FROM metadata WHERE key='initialized'").get()) {
      if (this.db.prepare('SELECT COUNT(*) AS n FROM cdc_events').get().n) this.db.prepare("INSERT INTO metadata VALUES ('initialized','true')").run();
      else this.resetDemo();
    }
  }
  backfillQuoteReferences() {
    // Upgrade current records only. The event journal retains the original source images.
    this.transaction(() => {
      const rows = this.db.prepare(`SELECT * FROM cdc_records WHERE entity_table IN ('quote_requests','quotes')
        AND data_json IS NOT NULL AND json_extract(data_json,'$.cpqReference') IS NULL`).all();
      const references = new Map();
      for (const row of rows) {
        const data = JSON.parse(row.data_json);
        const key = JSON.stringify([row.brand_id, data.requestId ?? null, data.requestId ? null : data.quoteId]);
        if (!references.has(key)) references.set(key, 'CPQ-' + randomUUID().slice(0, 8));
        data.cpqReference = references.get(key);
        if (row.system_id === 'cpq' || data.requestId) {
          data.origin = 'cpq';
          delete data.cartId;
        }
        const current = record(row.entity_table, data, row.occurred_at);
        this.db.prepare('UPDATE cdc_records SET data_json=? WHERE sequence=?').run(JSON.stringify(current), row.sequence);
      }
      if (rows.length) this.bumpRevision();
    });
  }
  transaction(fn) {
    const own = !this.db.isTransaction;
    if (own) this.db.exec('BEGIN IMMEDIATE');
    try { const result = fn(); if (own) this.db.exec('COMMIT'); return result; }
    catch (error) { if (own) this.db.exec('ROLLBACK'); throw error; }
  }
  bumpRevision() { this.db.prepare("UPDATE metadata SET value=CAST(value AS INTEGER)+1 WHERE key='cdc_revision'").run(); }
  revision() { return Number(this.db.prepare("SELECT value FROM metadata WHERE key='cdc_revision'").get().value); }
  subscribe(listener) { this.hub.on('commerce.event', listener); return () => this.hub.off('commerce.event', listener); }
  getSubscriptions() {
    const rows = this.db.prepare('SELECT * FROM subscriptions').all();
    return { subscriptions: DEFAULT_RULES.map(rule => ({ ...rule, enabled: !!rows.find(r => r.system_id === rule.systemId && r.entity_table === rule.table).enabled })) };
  }
  setSubscriptions(rules) {
    if (!Array.isArray(rules) || rules.length !== DEFAULT_RULES.length) throw new AppError('Supply all subscription rules.');
    const seen = new Set();
    for (const rule of rules) {
      if (!object(rule)) throw new AppError('Invalid subscription rule.');
      channel(rule.systemId, rule.table);
      const key = `${rule.systemId}.${rule.table}`;
      if (seen.has(key) || typeof rule.enabled !== 'boolean') throw new AppError('Subscription rules must be unique with boolean enabled values.');
      seen.add(key);
    }
    const before = this.getSubscriptions();
    this.transaction(() => {
      for (const rule of rules) this.db.prepare('UPDATE subscriptions SET enabled=? WHERE system_id=? AND entity_table=?').run(Number(rule.enabled), rule.systemId, rule.table);
      if (JSON.stringify(before) !== JSON.stringify(this.getSubscriptions())) this.bumpRevision();
    });
    this.hub.emit('commerce.event', { type: 'subscriptions.changed' });
    return this.getSubscriptions();
  }
  catalog() { return { brands: BRANDS, systems: SYSTEMS, tables: ['orders', 'carts', 'quote_requests', 'quotes'], ...this.getSubscriptions() }; }
  rawRecord(systemId, table, brandId, key) {
    return this.db.prepare('SELECT * FROM cdc_records WHERE system_id=? AND entity_table=? AND brand_id=? AND record_id=?').get(systemId, table, brandId, key);
  }
  decodeEvent(row) {
    if (row.system_id === 'custom') return { ...JSON.parse(row.legacy_json), sequence: row.sequence, eventId: row.event_id, occurredAt: row.occurred_at, receivedAt: row.received_at, systemId: 'custom', op: 'c', type: 'customer.custom', source: { ...CUSTOMER_SYSTEM, captureMode: 'custom-event' } };
    const before = row.before_json ? JSON.parse(row.before_json) : null;
    const after = row.after_json ? JSON.parse(row.after_json) : null;
    const data = after ?? before;
    let type;
    if (row.entity_table === 'orders') type = row.op === 'd' ? 'order.deleted' : after.status === 'cancelled' ? 'order.cancelled' : row.op === 'c' ? 'order.placed' : 'order.updated';
    else if (['quotes', 'quote_requests'].includes(row.entity_table))
      type = row.entity_table.slice(0, -1) + '.' + ({ c: 'created', u: 'updated', d: 'deleted' })[row.op];
    else type = row.op === 'd' ? 'cart.deleted' : after.nudgedAt && after.nudgedAt !== before?.nudgedAt ? 'cart.nudge_requested' : after.status === 'abandoned' && before?.status !== 'abandoned' ? 'cart.abandoned' : after.status === 'converted' ? 'cart.converted' : row.op === 'c' ? 'cart.created' : 'cart.updated';
    return { sequence: row.sequence, eventId: row.event_id, occurredAt: row.occurred_at, receivedAt: row.received_at,
      systemId: row.system_id, table: row.entity_table, op: row.op, brandId: row.brand_id, before, after,
      source: { systemId: row.system_id, name: SYSTEMS.find(s => s.id === row.system_id).name, table: row.entity_table, captureMode: row.capture_mode },
      type, payload: data, brandName: BRANDS.find(b => b.id === row.brand_id).name };
  }
  ingestCustomer(input, options = {}) {
    rejectCredentials(input);
    const payload = customerPayload(input), eventId = input.eventId === undefined ? randomUUID() : id(input.eventId, 'eventId');
    const existing = this.db.prepare('SELECT * FROM cdc_events WHERE event_id=?').get(eventId);
    if (existing) {
      if (existing.system_id !== 'custom' || existing.legacy_json !== JSON.stringify(payload)) throw new AppError('eventId already exists with different content.', 409);
      return { ok: true, duplicate: true, event: this.decodeEvent(existing) };
    }
    const now = new Date().toISOString();
    this.transaction(() => {
      this.db.prepare(`INSERT INTO cdc_events (event_id,occurred_at,received_at,system_id,entity_table,brand_id,record_id,op,capture_mode,legacy_json) VALUES (?,?,?,'custom','customers','',?,'c','custom-event',?)`).run(eventId, now, now, String(payload.data[payload.idField]), JSON.stringify(payload));
      this.bumpRevision();
    });
    const event = this.decodeEvent(this.db.prepare('SELECT * FROM cdc_events WHERE event_id=?').get(eventId));
    if (options.notify !== false) this.hub.emit('commerce.event', event);
    return { ok: true, duplicate: false, event };
  }
  ingest(input, options = {}) {
    if (input?.table === 'customers') return this.ingestCustomer(input, options);
    if (input?.type && !input?.op) return this.ingestLegacy(input, options);
    const event = validateCDC(input);
    const existing = this.db.prepare('SELECT * FROM cdc_events WHERE event_id=?').get(event.eventId);
    if (existing) {
      const old = validateCDC(this.decodeEvent(existing));
      if (JSON.stringify(old) !== JSON.stringify(event)) throw new AppError('eventId already exists with different content.', 409);
      return { ok: true, duplicate: true, event: this.decodeEvent(existing) };
    }
    const key = recordId(event.table, event.after ?? event.before);
    const previous = this.rawRecord(event.systemId, event.table, event.brandId, key);
    const previousData = previous?.data_json ? JSON.parse(previous.data_json) : null;
    // Version one accepted out-of-order timestamps. Preserve its receipt-ordered
    // state during the one-time migration; new CDC writes still reject stale changes.
    if (previous && event.occurredAt < previous.occurred_at && options.captureMode !== 'legacy-migration')
      throw new AppError('Stale CDC timestamp: refresh the source record before publishing.', 409);
    if (event.op === 'c' && previousData) {
      if (JSON.stringify(event.after) === JSON.stringify(previousData)) return { ok: true, duplicate: true, event: this.decodeEvent(this.db.prepare('SELECT * FROM cdc_events WHERE sequence=?').get(previous.sequence)) };
      throw new AppError('Record already exists. Use an update operation.', 409);
    }
    if (event.op !== 'c' && (!previousData || JSON.stringify(previousData) !== JSON.stringify(event.before)))
      throw new AppError('CDC before image does not match the current source record. Refresh and preview again.', 409);
    this.checkQuoteLinks(event);
    const captureMode = options.captureMode ?? (input.source?.captureMode === 'simulated-cdc' ? 'simulated-cdc' : 'external-cdc');
    let saved;
    this.transaction(() => {
      const result = this.db.prepare(`INSERT INTO cdc_events (event_id,occurred_at,received_at,system_id,entity_table,brand_id,record_id,op,before_json,after_json,capture_mode,legacy_json) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run(event.eventId, event.occurredAt, new Date().toISOString(), event.systemId, event.table, event.brandId, key, event.op,
          event.before ? JSON.stringify(event.before) : null, event.after ? JSON.stringify(event.after) : null, captureMode, options.legacy ? JSON.stringify(options.legacy) : null);
      this.db.prepare(`INSERT INTO cdc_records VALUES (?,?,?,?,?,?,?) ON CONFLICT (system_id,entity_table,brand_id,record_id) DO UPDATE SET data_json=excluded.data_json,occurred_at=excluded.occurred_at,sequence=excluded.sequence`)
        .run(event.systemId, event.table, event.brandId, key, event.after ? JSON.stringify(event.after) : null, event.occurredAt, result.lastInsertRowid);
      this.bumpRevision();
      saved = this.decodeEvent(this.db.prepare('SELECT * FROM cdc_events WHERE event_id=?').get(event.eventId));
    });
    if (options.notify !== false) this.hub.emit('commerce.event', saved);
    return { ok: true, duplicate: false, event: saved };
  }
  ingestLegacy(input, options = {}) {
    const event = validateEvent(input), p = event.payload;
    const existing = this.db.prepare('SELECT * FROM cdc_events WHERE event_id=?').get(event.eventId);
    if (existing) {
      if (existing.legacy_json !== JSON.stringify(event)) throw new AppError('eventId already exists with different content.', 409);
      return { ok: true, duplicate: true, event: this.decodeEvent(existing) };
    }
    const systemId = event.type === 'order.placed' ? 'erp' : 'ecommerce';
    const table = event.type === 'order.placed' ? 'orders' : 'carts';
    const key = p.orderId ?? p.cartId;
    const current = this.rawRecord(systemId, table, event.brandId, key);
    const before = current?.data_json ? JSON.parse(current.data_json) : null;
    let after, op = 'c';
    if (event.type === 'order.placed') {
      if (before) {
        if (before.amountCents !== p.amountCents || (before.cartId ?? null) !== (p.cartId ?? null)) throw new AppError('orderId already exists with different business data.', 409);
        return { ok: true, duplicate: true, event: this.decodeEvent(this.db.prepare('SELECT * FROM cdc_events WHERE sequence=?').get(current.sequence)) };
      }
      after = { ...p, status: 'placed', placedAt: event.occurredAt };
    } else if (event.type === 'cart.abandoned') {
      if (before) {
        if (before.amountCents !== p.amountCents) throw new AppError('cartId already exists with a different value.', 409);
        return { ok: true, duplicate: true, event: this.decodeEvent(this.db.prepare('SELECT * FROM cdc_events WHERE sequence=?').get(current.sequence)) };
      }
      after = { ...p, status: 'abandoned', abandonedAt: event.occurredAt, nudgedAt: null };
    } else {
      const cart = this.findCart(p.cartId, event.brandId);
      if (cart.converted_at) throw new AppError('Converted carts cannot be nudged.', 409);
      if (cart.nudged_at) return { ok: true, duplicate: true, event };
      op = 'u'; after = { ...before, nudgedAt: event.occurredAt };
    }
    return this.ingest({ eventId: event.eventId, occurredAt: event.occurredAt, systemId, table, op, brandId: event.brandId, before: op === 'c' ? null : before, after },
      { ...options, legacy: event, captureMode: options.captureMode ?? (event.source === 'demo-history' ? 'simulated-cdc' : 'normalized-event') });
  }
  sourceRecords({ systemId, table, brandId = 'all' } = {}) {
    channel(systemId, table); if (brandId !== 'all') brand(brandId);
    const rows = this.db.prepare('SELECT * FROM cdc_records WHERE system_id=? AND entity_table=? AND data_json IS NOT NULL ORDER BY sequence DESC').all(systemId, table)
      .filter(r => brandId === 'all' || r.brand_id === brandId);
    return { records: rows.map(r => ({ recordId: r.record_id, brandId: r.brand_id, data: JSON.parse(r.data_json), occurredAt: r.occurred_at })), systemId, table, revision: this.revision() };
  }
  customers() {
    const customers = new Map([['123', 'SYNTHETIC Demo Customer'], ['124', 'Demo Buyer West']]);
    for (const row of this.db.prepare("SELECT record_id, legacy_json FROM cdc_events WHERE system_id='custom' ORDER BY sequence").all()) {
      const { data } = JSON.parse(row.legacy_json);
      customers.set(row.record_id, typeof data.name === 'string' ? data.name : row.record_id);
    }
    return [...customers].map(([id, name]) => ({ id, name }));
  }
  getQuotes({ customerId, salesAgent, origin } = {}) {
    const rows = this.sourceRecords({ systemId: 'erp', table: 'quotes' }).records;
    return rows.map(({ brandId, data }) => ({ brandId, ...data }))
      .filter(q => (!customerId || q.customerId === customerId) && (!origin || q.origin === origin)
        && (!salesAgent || q.salesAgent?.toLowerCase() === salesAgent.trim().toLowerCase()));
  }
  checkQuoteLinks({ systemId, table, brandId, before, after }) {
    if (!after || table === 'carts') return;
    if (before && ['customerId', 'origin', 'salesAgent', 'requestId', 'cpqReference'].some(k => before[k] !== after[k]))
      throw new AppError('Quote customer, creator and links cannot change.');
    if (table === 'orders') {
      if (!after.cpqReference || before) return;
      const quote = this.getQuotes().find(q => q.brandId === brandId && q.cpqReference === after.cpqReference);
      if (!quote || quote.status === 'expired') throw new AppError('Choose a matching quote.');
      for (const source of ['erp', 'ecommerce']) {
        if (this.sourceRecords({ systemId: source, table, brandId }).records.some(r => r.data.cpqReference === after.cpqReference && r.recordId !== after.orderId))
          throw new AppError('This quote already has an order.', 409);
      }
      return;
    }
    if (before && before.cartId !== after.cartId) throw new AppError('Cart links cannot change.');
    if (before) return;
    if (!this.customers().some(c => c.id === after.customerId)) throw new AppError('Unknown customer.');
    const requests = ['cpq','ecommerce'].flatMap(source => this.sourceRecords({ systemId: source, table: 'quote_requests', brandId }).records);
    if (this.getQuotes().some(q => q.brandId === brandId && q.cpqReference === after.cpqReference))
      throw new AppError('This CPQ reference already has a quote.', 409);
    if (table === 'quote_requests') {
      if (requests.some(r => r.recordId === after.requestId || r.data.cpqReference === after.cpqReference))
        throw new AppError('Request ID or CPQ reference already used.', 409);
      if (after.origin !== systemId) throw new AppError('Request origin must match the source system.');
      if (systemId === 'cpq') return;
      const cart = JSON.parse(this.rawRecord('ecommerce', 'carts', brandId, after.cartId)?.data_json ?? 'null');
      if (cart?.status !== 'active') throw new AppError('Choose an active cart from this brand.');
    } else {
      const request = requests.find(r => r.data.cpqReference === after.cpqReference)?.data;
      if ((request || after.requestId) && (!request || request.requestId !== after.requestId ||
          request.origin !== after.origin || request.customerId !== after.customerId || request.status === 'rejected'))
        throw new AppError('Choose a matching request for this customer and brand.');
    }
  }
  advanceQuote({ action, systemId, brandId, recordId, amountCents = 14900, customerId = '123' }, notify = true) {
    const events = [];
    const publish = input => {
      const { event } = this.simulatePreview({ brandId, op: 'c', ...input });
      events.push(this.ingest(event, { notify: false, captureMode: 'simulated-cdc' }).event);
      return event.after;
    };
    const result = this.transaction(() => {
      if (action === 'request') {
        const cart = systemId === 'ecommerce' && publish({ systemId, table: 'carts', status: 'active', amountCents });
        return publish({ systemId, table: 'quote_requests', customerId, amountCents, cartId: cart?.cartId });
      }
      const approve = action === 'approve';
      if (!approve && action !== 'convert') throw new AppError('Unknown quote action.');
      const table = approve ? 'quote_requests' : 'quotes';
      const source = { systemId, table, recordId };
      const current = this.simulatePreview({ ...source, brandId, op: 'u' }).event.before;
      if (approve ? !current.status.endsWith('_pending') : current.status !== 'pending_order')
        throw new AppError('This record is no longer pending.', 409);
      const common = { systemId: 'erp', cpqReference: current.cpqReference, amountCents: current.amountCents };
      const next = approve
        ? publish({ ...common, table: 'quotes', origin: current.origin, requestId: recordId, customerId: current.customerId })
        : publish({ ...common, table: 'orders' });
      publish({ ...source, op: 'u', status: approve ? 'approved' : 'converted' });
      return next;
    });
    if (notify) for (const event of events) this.hub.emit('commerce.event', event);
    return result;
  }
  simulatePreview(input) {
    if (!object(input)) throw new AppError('A simulator configuration is required.');
    if (input.table === 'customers') return { event: { ...customerPayload(input), eventId: randomUUID() } };
    const { systemId, table, op, brandId } = input;
    channel(systemId, table); brand(brandId);
    if (!['c', 'u', 'd'].includes(op)) throw new AppError('Choose a create, update or delete operation.');
    const key = input.recordId ? id(input.recordId, 'recordId') : op === 'c' ? `${({ orders:'ORD', carts:'CART', quotes:'Q', quote_requests:'QR' })[table]}-${randomUUID().slice(0, 8)}` : id(input.recordId, 'recordId');
    const stored = this.rawRecord(systemId, table, brandId, key);
    const before = stored?.data_json ? JSON.parse(stored.data_json) : null;
    if (op === 'c' && before) throw new AppError('Record already exists. Select update or choose a new ID.', 409);
    if (op !== 'c' && !before) throw new AppError('Select an existing source record.', 404);
    const occurredAt = new Date().toISOString();
    let after = null;
    if (op !== 'd') {
      const data = { ...before, amountCents: input.amountCents ?? before?.amountCents ?? 14900, currency: 'EUR', status: input.status ?? before?.status ?? (table === 'orders' ? 'placed' : 'abandoned') };
      if (table === 'quotes' || table === 'quote_requests') {
        const request = table === 'quote_requests';
        if (!before) {
          const origin = request ? systemId : input.origin;
          const linked = !request && input.requestId && ['cpq','ecommerce'].includes(origin)
            ? JSON.parse(this.rawRecord(origin, 'quote_requests', brandId, input.requestId)?.data_json ?? 'null') : null;
          data.cpqReference = input.cpqReference ?? linked?.cpqReference ?? 'CPQ-' + randomUUID().slice(0, 8);
          Object.assign(data, { customerId: input.customerId, origin, pricingValidated: origin === 'ecommerce',
            cartId: input.cartId, requestId: input.requestId, salesAgent: input.salesAgent,
            status: input.status ?? (request ? 'manager_pending' : 'pending_order'), [keys[table]]: key });
        }
      } else if (table === 'orders') {
        if (!before && input.cpqReference) data.cpqReference = input.cpqReference;
        data.orderId = key; data.placedAt = before?.placedAt ?? occurredAt;
        if (input.cartId !== undefined) { if (input.cartId === '') delete data.cartId; else data.cartId = input.cartId; }
      } else {
        data.cartId = key;
        data.abandonedAt = before?.abandonedAt ?? (data.status === 'abandoned' ? occurredAt : null);
        data.nudgedAt = before?.nudgedAt ?? null;
      }
      after = record(table, data, occurredAt);
    }
    const event = validateCDC({ eventId: randomUUID(), occurredAt, systemId, table, op, brandId, before: op === 'c' ? null : before, after });
    this.checkQuoteLinks(event);
    return { event: { ...event, source: { systemId, name: SYSTEMS.find(s => s.id === systemId).name, table, captureMode: 'simulated-cdc' } } };
  }
  hubEvents(filters = {}) {
    const { systemId = 'all', table = 'all', op = 'all', brandId = 'all' } = filters;
    if (systemId !== 'all' && ![...SYSTEMS, CUSTOMER_SYSTEM].some(s => s.id === systemId)) throw new AppError('Unknown source system.');
    if (table !== 'all' && !['orders', 'carts', 'customers', 'quotes', 'quote_requests'].includes(table)) throw new AppError('Unknown source table.');
    if (op !== 'all' && !['c', 'u', 'd'].includes(op)) throw new AppError('Unknown CDC operation.');
    if (brandId !== 'all') brand(brandId);
    const limit = Number(filters.limit ?? 50), offset = Number(filters.offset ?? 0);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100 || !Number.isSafeInteger(offset) || offset < 0) throw new AppError('Use limit 1–100 and a nonnegative integer offset.');
    const conditions = [], values = [];
    for (const [column, value] of [['system_id', systemId], ['entity_table', table], ['op', op], ['brand_id', brandId]]) {
      if (value !== 'all') { conditions.push(`${column}=?`); values.push(value); }
    }
    const where = conditions.length ? ' WHERE ' + conditions.join(' AND ') : '';
    const total = this.db.prepare('SELECT COUNT(*) AS count FROM cdc_events' + where).get(...values).count;
    const events = this.db.prepare('SELECT * FROM cdc_events' + where + ' ORDER BY sequence DESC LIMIT ? OFFSET ?').all(...values, limit, offset).map(r => this.decodeEvent(r));
    return { events, total, limit, offset, revision: this.revision(), systems: [...SYSTEMS, CUSTOMER_SYSTEM], brands: BRANDS };
  }
  selectedRecords() {
    const rules = this.getSubscriptions().subscriptions;
    const canonical = new Map();
    const rows = this.db.prepare('SELECT * FROM cdc_records ORDER BY occurred_at,sequence').all();
    for (const row of rows) {
      if (!rules.some(r => r.enabled && r.systemId === row.system_id && r.table === row.entity_table)) continue;
      canonical.set(`${row.entity_table}:${row.brand_id}:${row.record_id}`, row);
    }
    return [...canonical.values()].filter(r => r.data_json).map(r => ({ ...r, data: JSON.parse(r.data_json) }));
  }
  dashboard(brandId = 'all', now = new Date()) {
    if (brandId !== 'all') brand(brandId);
    const selected = this.selectedRecords().filter(r => brandId === 'all' || r.brand_id === brandId);
    const orders = selected.filter(r => r.entity_table === 'orders' && r.data.status === 'placed');
    const carts = selected.filter(r => r.entity_table === 'carts');
    const linkedOrder = c => orders.find(o => o.brand_id === c.brand_id && o.data.cartId === c.record_id);
    const customers = new Map(this.customers().map(c => [c.id, c.name]));
    const requests = selected.filter(r => r.entity_table === 'quote_requests');
    const quotes = selected.filter(r => r.entity_table === 'quotes');
    const key = (row, id) => row.brand_id + ':' + id;
    const byRequest = new Map(requests.map(r => [key(r, r.record_id), r]));
    const requestFor = q => byRequest.get(key(q, q.data.requestId));
    const quoted = new Set(quotes.filter(q => q.data.requestId).map(q => key(q, q.data.requestId)));
    const ordered = new Set(orders.filter(o => o.data.cartId).map(o => key(o, o.data.cartId)));
    const byReference = new Map(quotes.map(q => [key(q, q.data.cpqReference), q]));
    const quoteOrders = orders.filter(o => o.data.cpqReference && byReference.has(key(o, o.data.cpqReference)));
    const converted = new Set(quoteOrders.map(o => key(o, o.data.cpqReference)));
    const pending = requests.filter(r => r.data.status.endsWith('_pending') && !quoted.has(key(r, r.record_id)));
    const outstanding = quotes.filter(q => q.data.status === 'pending_order' && !converted.has(key(q, q.data.cpqReference)));
    const open = carts.filter(c => c.data.status === 'abandoned' && !ordered.has(key(c, c.record_id)));
    const waiting = [...open, ...pending, ...outstanding];
    // Use the cart image at request creation, even after subsequent cart edits or deletion.
    const originalCart = this.db.prepare(`SELECT after_json FROM cdc_events
      WHERE system_id='ecommerce' AND entity_table='carts' AND brand_id=? AND record_id=?
        AND sequence < (SELECT MAX(sequence) FROM cdc_events WHERE system_id='ecommerce'
          AND entity_table='quote_requests' AND brand_id=? AND record_id=? AND op='c')
      ORDER BY sequence DESC LIMIT 1`);
    const describe = row => {
      const request = row.entity_table === 'quotes' ? requestFor(row) : row;
      const snapshot = request?.data.cartId && originalCart.get(row.brand_id, request.data.cartId, row.brand_id, request.record_id);
      return { ...row.data, systemId: row.system_id, brandId: row.brand_id, customerName: customers.get(row.data.customerId),
        request: request?.data, cart: snapshot && JSON.parse(snapshot.after_json) };
    };
    const recovered = carts.map(c => ({ cart: c, order: linkedOrder(c) })).filter(r => r.order && r.cart.data.abandonedAt && r.cart.data.abandonedAt <= r.order.data.placedAt);
    const sum = rows => rows.reduce((total, r) => total + r.data.amountCents, 0);
    const monthKey = date => date.toISOString().slice(0, 7);
    const monthly = Array.from({ length: 6 }, (_, index) => {
      const date = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 5 + index, 1));
      const month = monthKey(date), rows = orders.filter(o => o.data.placedAt.startsWith(month));
      return { month, label: date.toLocaleDateString('en-GB', { month: 'short', timeZone: 'UTC' }), grossOrderValueCents: sum(rows), orderCount: rows.length };
    });
    const end = monthKey(new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)));
    const visible = orders.filter(o => o.data.placedAt >= monthly[0].month && o.data.placedAt < end);
    const rules = this.getSubscriptions().subscriptions;
    const events = this.db.prepare('SELECT * FROM cdc_events ORDER BY sequence DESC').all().filter(e => (brandId === 'all' || e.brand_id === brandId) && rules.some(r => r.enabled && r.systemId === e.system_id && r.table === e.entity_table));
    return { demo: true, currency: 'EUR', timezone: 'UTC', asOf: now.toISOString(), brands: BRANDS, systems: SYSTEMS, subscriptions: rules, revision: this.revision(),
      quoteOrders: quoteOrders.map(o => ({ ...describe(byReference.get(key(o, o.data.cpqReference))), ...o.data })),
      quoteRequests: pending.map(describe), quotes: outstanding.map(describe),
      summary: { waitingValueCents: sum(waiting), requestValueCents: sum(pending), quoteValueCents: sum(outstanding), grossOrderValueCents: sum(visible), currentMonthValueCents: monthly.at(-1).grossOrderValueCents,
        previousMonthValueCents: monthly.at(-2).grossOrderValueCents, currentMonthOrders: monthly.at(-1).orderCount,
        openCartValueCents: sum(open), openCartCount: open.length, nudgedCartCount: open.filter(c => c.data.nudgedAt).length,
        recoveredValueCents: recovered.reduce((total, r) => total + r.order.data.amountCents, 0), recoveredCartCount: recovered.length, totalEvents: events.length },
      monthly,
      brandPerformance: BRANDS.filter(b => brandId === 'all' || b.id === brandId).map(b => ({ ...b, grossOrderValueCents: sum(visible.filter(o => o.brand_id === b.id)), orderCount: visible.filter(o => o.brand_id === b.id).length,
        waitingValueCents: sum(waiting.filter(r => r.brand_id === b.id)),
        openCartValueCents: sum(open.filter(c => c.brand_id === b.id)), openCartCount: open.filter(c => c.brand_id === b.id).length })),
      carts: open.sort((a, b) => b.data.amountCents - a.data.amountCents).map(c => ({ cartId: c.record_id, brandId: c.brand_id, brandName: BRANDS.find(b => b.id === c.brand_id).name,
        systemId: c.system_id, amountCents: c.data.amountCents, currency: 'EUR', abandonedAt: c.data.abandonedAt, nudgedAt: c.data.nudgedAt, status: c.data.nudgedAt ? 'nudged' : 'open' })),
      recentEvents: events.slice(0, 24).map(r => this.decodeEvent(r)),
      hub: { subscriberCount: this.hub.listenerCount('commerce.event'), latestEventId: events[0]?.event_id ?? null, totalEvents: this.db.prepare('SELECT COUNT(*) AS n FROM cdc_events').get().n },
    };
  }
  findCart(cartId, brandId) {
    const rows = this.sourceRecords({ systemId: 'ecommerce', table: 'carts', brandId: brandId ?? 'all' }).records.filter(r => r.recordId === cartId);
    if (!rows.length) throw new AppError('Cart not found.', 404);
    if (rows.length > 1) throw new AppError('Specify brandId for this cart.', 409);
    const cart = rows[0];
    const order = this.db.prepare("SELECT * FROM cdc_records WHERE entity_table='orders' AND data_json IS NOT NULL").all()
      .map(r => ({ ...r, data: JSON.parse(r.data_json) })).find(o => o.brand_id === cart.brandId && o.data.cartId === cartId && o.data.status === 'placed');
    return { brand_id: cart.brandId, cart_id: cartId, amount_cents: cart.data.amountCents, abandoned_at: cart.data.abandonedAt, nudged_at: cart.data.nudgedAt,
      converted_at: cart.data.status === 'converted' ? cart.occurredAt : order?.data.placedAt ?? null, order_id: order?.data.orderId ?? null };
  }
  simulate(action, input = {}) {
    const brandId = input.brandId ?? BRANDS[0].id;
    const common = { eventId: randomUUID(), occurredAt: new Date().toISOString(), brandId, source: 'demo-simulator' };
    if (action === 'order') return this.ingest({ ...common, type: 'order.placed', payload: { orderId: `ORD-${randomUUID().slice(0, 8)}`, amountCents: input.amountCents ?? 24900, currency: 'EUR' } });
    if (action === 'abandon') return this.ingest({ ...common, type: 'cart.abandoned', payload: { cartId: `CART-${randomUUID().slice(0, 8)}`, amountCents: input.amountCents ?? 17900, currency: 'EUR' } });
    if (action === 'nudge' || action === 'recover') {
      id(input.cartId, 'cartId'); const cart = this.findCart(input.cartId, input.brandId);
      if (cart.converted_at) throw new AppError('This cart has already checked out.', 409);
      if (action === 'nudge') return this.ingest({ ...common, brandId: cart.brand_id, type: 'cart.nudge_requested', payload: { cartId: cart.cart_id } });
      return this.ingest({ ...common, brandId: cart.brand_id, type: 'order.placed', payload: { orderId: `ORD-${randomUUID().slice(0, 8)}`, cartId: cart.cart_id, amountCents: cart.amount_cents, currency: 'EUR' } });
    }
    throw new AppError('Unknown simulator action.', 404);
  }
  migrateLegacy() {
    if (this.db.prepare("SELECT value FROM metadata WHERE key='cdc_migrated'").get()) return;
    this.transaction(() => {
      if (this.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='events'").get()) {
        for (const row of this.db.prepare('SELECT * FROM events ORDER BY sequence').all())
          this.ingestLegacy({ eventId: row.event_id, type: row.type, occurredAt: row.occurred_at, brandId: row.brand_id, source: row.source, payload: JSON.parse(row.payload) }, { notify: false, captureMode: 'legacy-migration' });
      }
      this.db.prepare("INSERT INTO metadata VALUES ('cdc_migrated','true')").run();
    });
  }
  resetDemo() {
    this.transaction(() => {
      this.db.exec('DELETE FROM cdc_events; DELETE FROM cdc_records;');
      const now = new Date();
      for (let m = 5; m >= 0; m--) for (let b = 0; b < BRANDS.length; b++) for (let i = 0; i < 8; i++) {
        if (m === 0 && b === 0 && i === 0) continue; // Replaced by the converted demo quote below.
        const day = Math.min(2 + i * 3, m === 0 ? now.getUTCDate() : 26);
        this.ingest({ eventId: `seed-order-${m}-${b}-${i}`, type: 'order.placed', occurredAt: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - m, day, 0)).toISOString(),
          brandId: BRANDS[b].id, source: 'demo-history', payload: { orderId: `DEMO-${m}-${b}-${i}`, amountCents: 65000 + (5 - m) * 12000 + b * 16000 + i * 7300, currency: 'EUR' } }, { notify: false });
      }
      for (let i = 0; i < 7; i++) this.ingest({ eventId: `seed-cart-${i}`, type: 'cart.abandoned', occurredAt: new Date(now.getTime() - (i * 7 + 2) * 3600_000).toISOString(), brandId: BRANDS[i % 3].id, source: 'demo-history',
        payload: { cartId: `CART-DEMO-${1001 + i}`, amountCents: [42900, 18900, 32500, 89500, 24900, 15900, 57900][i], currency: 'EUR' } }, { notify: false });
      this.ingest({ eventId: 'seed-nudge', type: 'cart.nudge_requested', occurredAt: new Date(now.getTime() - 3600_000).toISOString(), brandId: 'northstar', source: 'demo-history', payload: { cartId: 'CART-DEMO-1001' } }, { notify: false });
      for (const [index, amountCents] of [42000, 89500, 125000, 68000].entries()) {
        const brandId = BRANDS[index % 3].id;
        const systemId = index % 2 ? 'ecommerce' : 'cpq';
        const request = this.advanceQuote({ action: 'request', brandId, systemId, amountCents, customerId: index % 2 ? '124' : '123' }, false);
        if (index < 2) continue;
        const quote = this.advanceQuote({ action: 'approve', brandId, systemId, recordId: request.requestId }, false);
        if (index === 3) this.advanceQuote({ action: 'convert', brandId, systemId: 'erp', recordId: quote.quoteId }, false);
      }
      this.db.prepare("INSERT OR REPLACE INTO metadata VALUES ('initialized','true')").run();
    });
    this.hub.emit('commerce.event', { type: 'demo.reset' });
  }
  close() { this.hub.removeAllListeners(); this.db.close(); }
}
