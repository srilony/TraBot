import test from 'node:test';
import assert from 'node:assert/strict';
import { CommerceStore } from '../src/store.mjs';
import { WorkflowEngine, validateWorkflow } from '../src/workflows.mjs';

function setup(t) {
  const store = new CommerceStore(':memory:', { seed: false });
  t.after(() => store.close());
  function send(table, recordId, data = {}, op = 'c') {
    const systemId = { carts: 'ecommerce', quotes: 'erp', quote_requests: 'ecommerce' }[table];
    const { event } = store.simulatePreview({ systemId, table, recordId, brandId: 'northstar', op, ...data });
    return store.ingest(event).event;
  }
  store.ingest({ table: 'customers', idField: 'customerid', data: { customerid: 42, name: 'Buyer A' } });
  send('carts', 'cart', { amountCents: 5000, status: 'active' });
  return { store, send };
}

test('E-commerce approvals retain original cart details and roll forward to ERP without double counting', t => {
  const { store, send } = setup(t);
  const event = send('quote_requests', 'req', { customerId: '42', cartId: 'cart', amountCents: 4500 });
  assert.equal(event.after.pricingValidated, true);
  assert.equal(store.dashboard().quoteRequests[0].status, 'manager_pending');
  send('carts', 'cart', { amountCents: 7000 }, 'u');
  send('quote_requests', 'req', { status: 'sales_pending' }, 'u');
  const dash = store.dashboard();
  assert.equal(dash.quoteRequests[0].customerName, 'Buyer A');
  assert.equal(dash.quoteRequests[0].cart.amountCents, 5000);
  assert.equal(dash.summary.waitingValueCents, 4500);
  send('quotes', 'erp1', { origin: 'ecommerce', customerId: '42', requestId: 'req', amountCents: 4200 });
  assert.equal(store.dashboard().quoteRequests.length, 0);
  assert.equal(store.dashboard().summary.waitingValueCents, 4200);
  assert.equal(store.dashboard().quotes[0].cart.cartId, 'cart');
  send('quotes', 'erp1', { status: 'converted' }, 'u');
  assert.equal(store.dashboard().summary.waitingValueCents, 0);
  assert.equal(store.getQuotes().length, 1);
});

test('preview and external CDC reject invalid links, creator and pricing metadata', t => {
  const { store, send } = setup(t);
  assert.throws(() => send('quote_requests', 'bad', { customerId: '42', cartId: 'missing' }), /cart/);
  const event = send('quote_requests', 'req', { customerId: '42', cartId: 'cart' });
  assert.throws(() => store.ingest({ ...event, eventId: 'invalid', after: { ...event.after, pricingValidated: false } }), /pricing/);
  assert.throws(() => send('quotes', 'bad', { customerId: '123', origin: 'ecommerce', requestId: 'req' }), /matching request/);
  assert.throws(() => send('quotes', 'bad', { customerId: '42', origin: 'sales_agent' }), /sales agent/);
});

test('Get Quotes reads all ERP records, filters by customer and creator, and requires a schedule', async t => {
  const { store, send } = setup(t);
  send('quotes', 'a', { origin: 'sales_agent', salesAgent: 'Alex Lee', customerId: '42' });
  send('quotes', 'b', { origin: 'ecommerce', customerId: '42' });
  send('quotes', 'c', { origin: 'sales_agent', salesAgent: 'Alex Lee', customerId: '123' });
  assert.equal(store.getQuotes().length, 3);
  assert.equal(store.getQuotes({ customerId: '42' }).length, 2);
  assert.equal(store.getQuotes({ origin: 'ecommerce' })[0].quoteId, 'b');
  const engine = new WorkflowEngine(store);
  const flow = { name: 'Review', nodes: [
    { id: 'start', type: 'schedule_trigger', config: { startAt: new Date().toISOString(), interval: 1, unit: 'days' } },
    { id: 'lookup', type: 'get_quotes', config: { customerId: '42', salesAgent: 'alex lee' } },
  ], edges: [{ id: 'one', source: 'start', target: 'lookup', port: 'next' }] };
  try {
    const run = await engine.test(engine.save(flow).id);
    assert.equal(run.status, 'succeeded');
    assert.equal(run.context.nodes.lookup.count, 1);
    assert.equal(run.context.nodes.lookup.quotes[0].quoteId, 'a');
    flow.nodes[0] = { id: 'start', type: 'event_trigger', config: { matches: [{ systemId: 'erp', table: 'quotes', op: 'c' }] } };
    assert.ok(validateWorkflow(flow).errors.some(e => e.message.includes('requires a schedule')));
    assert.throws(() => engine.save({ ...flow, enabled: true }), /requires a schedule/);
  } finally { await engine.close(); }
});

test('both request sources advance once, independently of direct checkouts', t => {
  const { store, send } = setup(t);
  const brandId = 'northstar';
  send('carts', 'abandoned');
  assert.throws(() => send('quote_requests', 'bad', { customerId: '42', cartId: 'abandoned' }), /active cart/);
  assert.throws(() => send('quote_requests', 'bad', { systemId: 'cpq', customerId: '42', cartId: 'cart' }), /cannot reference/);
  for (const systemId of ['cpq', 'ecommerce']) {
    const request = store.advanceQuote({ action: 'request', systemId, brandId });
    assert.equal(Boolean(request.cartId), systemId === 'ecommerce');
    assert.equal(store.dashboard().quoteRequests.length, 1);
    const approve = { action: 'approve', brandId, systemId, recordId: request.requestId };
    const quote = store.advanceQuote(approve);
    assert.throws(() => store.advanceQuote(approve), /pending/);
    assert.equal(quote.cpqReference, request.cpqReference);
    assert.equal(store.dashboard().quoteRequests.length, 0);
    send('orders', 'checkout-' + systemId, { systemId: 'erp', cartId: request.cartId });
    assert.equal(store.dashboard().quotes.length, 1);
    const convert = { action: 'convert', brandId, systemId: 'erp', recordId: quote.quoteId };
    const order = store.advanceQuote(convert);
    assert.equal(order.cpqReference, request.cpqReference);
    assert.throws(() => store.advanceQuote(convert), /pending/);
    assert.equal(store.dashboard().quotes.length, 0);
    assert.equal(store.dashboard().quoteOrders.at(-1).quoteId, quote.quoteId);
  }
  assert.equal(store.dashboard().quoteOrders.length, 2);
  assert.equal(store.dashboard().summary.currentMonthOrders, 4);
});
