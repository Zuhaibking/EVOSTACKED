/**
 * Project backend end to end, against real SQLite files in a temporary folder: empty start, website
 * forms → collections, validation, persistence, isolation, samples, revenue rules and form changes.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

process.env.EVOSTACK_PLATFORM_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'evo-platform-'))

async function check() {
  const { FORM_HELPER_PATH, withFormHelper } = await import('./form-helper')
  const { addUsage, describeUsage } = await import('./model-usage')
  const { normalizeBlueprint, sampleRows } = await import('./platform/blueprint')
  const db = await import('./platform/db')
  const { alignBlueprintToForms, extractFormHints } = await import('./platform/forms')
  const { computeMetrics } = await import('./platform/metrics')
  const { rawPresetBlueprint } = await import('./platform/presets')
  const { validateRecord } = await import('./platform/validate')
  const { runWorkflows } = await import('./platform/workflows')

  const hook = (collection: string, inputs: string, options = '') => ({
    file_path: 'components/Form.tsx',
    file_content: `import { useRecordForm } from '../lib/use-record-form'
      export default function Form() { const form = useRecordForm('${collection}'${options}); return <form {...form.formProps}>${inputs}</form> }`,
  })
  const submit = (projectId: string, collection: string, data: Record<string, unknown>) => {
    const c = db.getCollection(db.getMeta(projectId)!, collection)
    assert.ok(c?.publicCreate, `${collection} accepts submissions`)
    const v = validateRecord(c, data, { mode: 'create', public: true })
    if (!v.ok) return v
    const record = db.createRecord(projectId, c.key, v.data, 'website')
    runWorkflows(projectId, { kind: 'created', collection: c.key, record, source: 'website' })
    return { ok: true as const, record, key: c.key }
  }
  const provision = (projectId: string, preset: 'booking' | 'ecommerce' | 'restaurant', files: { file_path: string; file_content: string }[]) => {
    const { blueprint } = alignBlueprintToForms(normalizeBlueprint(rawPresetBlueprint(preset)), extractFormHints(files))
    return db.provisionProject({ projectId, ownerId: 'owner', spec: null, blueprint })
  }

  // The helper is supplied by the platform and never mistaken for one of the site's forms.
  const site = withFormHelper([hook('reservations', '<input name="customer_name" />')])
  assert.equal(site.at(-1)!.file_path, FORM_HELPER_PATH)
  assert.equal(withFormHelper(site).length, 2)
  assert.deepEqual(Object.keys(extractFormHints(site).forms), ['reservations'])
  const cart = extractFormHints([hook('orders', '<input name="customer_name"/><textarea name="notes"/>', ', { extra: { items: text, total } }')])
  assert.deepEqual(cart.forms.orders.sort(), ['customer_name', 'items', 'notes', 'total'])
  assert.equal(cart.controls.orders.notes, 'textarea')
  // As the models really write it: brackets and commas inside template literals, two forms in one file, inputs from a list.
  const twoForms = extractFormHints([{ file_path: 'components/Footer.tsx', file_content: `
    const fields = [{ name: 'customer_name', label: 'Full name' }, { name: 'postcode', label: 'Postcode' }]
    function Basket() { const form = useRecordForm('orders', { extra: { items: items.map((p) => \`\${p.qty} x \${p.name} (\${money(p.price)} each)\`).join(', '), subtotal, total: sum(a, b) }, onSuccess: clear })
      return <form {...form.formProps}>{fields.map((field) => <Field key={field.name} {...field} />)}</form> }
    function News() { const form = useRecordForm('signups'); return <form {...form.formProps}><input name="email" type="email"/></form> }
    function Contact() { const form = useRecordForm('leads'); return <form {...form.formProps}><input name="name"/><textarea name="message"/></form> }` }])
  assert.deepEqual(twoForms.forms.orders.sort(), ['customer_name', 'items', 'postcode', 'subtotal', 'total'])
  assert.deepEqual(twoForms.forms.signups, ['email'])
  assert.deepEqual(twoForms.forms.leads, ['name', 'message'])
  const attribute = extractFormHints([{ file_path: 'a.tsx', file_content: '<form data-evo-collection="leads"><input name="email" type="email"/></form><input name="search"/>' }])
  assert.deepEqual(attribute.forms, { leads: ['email'] })

  // Rental: the form key is not a collection of the business; the submission must still be stored.
  const rental = [hook('reservations', '<input name="customer_name"/><input name="email" type="email"/><input name="check_in" type="date"/><input name="check_out" type="date"/><input name="guests" type="number"/><select name="property"></select>')]
  const meta = provision('rental', 'booking', rental)
  assert.deepEqual(Object.values(db.countRecords('rental')).filter(Boolean), [], 'A new project has no records')
  assert.ok(!db.listEvents('rental').some((e) => e.type === 'record.created'), 'and no invented activity')
  for (const m of computeMetrics('rental').metrics) assert.equal(m.value, 0, m.key)
  const stay = submit('rental', 'reservations', { customer_name: 'Ada', email: 'ada@example.com', check_in: '2027-01-10', check_out: '2027-01-14', guests: '2', property: 'Lake House' })
  assert.ok(stay.ok, JSON.stringify(stay))
  const row = db.getRecord('rental', stay.key, stay.record.id)!
  assert.equal(row.check_in, '2027-01-10')
  assert.equal(row.guests, 2)
  assert.equal(row.property, 'Lake House')
  assert.equal(db.getCollection(db.getMeta('rental')!, 'reservations')!.key, stay.key, 'The form key resolves to its collection')
  assert.ok(meta.blueprint.collections.every((c) => c.fields.every((f) => f.type !== 'relation' || !f.required)), 'Links to empty collections are optional')

  // Refused input stores nothing; admin changes persist after the file is reopened.
  const before = db.countRecords('rental')
  const refused = submit('rental', 'reservations', { customer_name: 'Bad', email: 'not-an-email' })
  assert.equal(refused.ok, false)
  assert.deepEqual(db.countRecords('rental'), before)
  const status = db.getCollection(db.getMeta('rental')!, stay.key)!.statusField!
  db.updateRecord('rental', stay.key, stay.record.id, { [status]: 'confirmed' })
  db.closeProject('rental')
  assert.equal(db.getRecord('rental', stay.key, stay.record.id)![status], 'confirmed')

  // A form edited or added later gets its columns and collection; stored records survive.
  const later = db.syncWebsiteForms('rental', extractFormHints([
    ...rental, hook('reservations', '<input name="pet_name"/>'), hook('volunteer_applications', '<input name="name"/><input name="email" type="email"/>'),
  ]))
  assert.equal(later.length, 2, later.join(', '))
  assert.equal(db.syncWebsiteForms('rental', extractFormHints(rental)).length, 0, 'Removing a form removes nothing')
  assert.equal(db.getRecord('rental', stay.key, stay.record.id)!.check_out, '2027-01-14')
  assert.ok(submit('rental', 'reservations', { customer_name: 'Bo', pet_name: 'Rex' }).ok)
  assert.ok(submit('rental', 'volunteer_applications', { name: 'Cy', email: 'cy@example.com' }).ok)

  // Shop: revenue is money that was paid, and projects never see each other's data.
  provision('shop', 'ecommerce', [hook('orders', '<input name="customer_name"/><input name="email"/>', ', { extra: { items, total } }')])
  const order = submit('shop', 'orders', { customer_name: 'Dee', email: 'dee@example.com', customer_email: 'dee@example.com', items: '2 x Cup', total: 40 })
  assert.ok(order.ok, JSON.stringify(order))
  const figure = (key: string) => computeMetrics('shop').metrics.find((m) => m.key === key)!
  const revenueChart = () => computeMetrics('shop').charts.find((c) => c.key === 'revenue_over_time')!.points.reduce((sum, p) => sum + p.y, 0)
  assert.equal(figure('revenue').value, 0, 'An unpaid order is not revenue')
  assert.equal(revenueChart(), 0)
  db.updateRecord('shop', 'orders', order.record.id, { payment_status: 'paid' })
  assert.equal(figure('revenue').value, 40)
  assert.equal(revenueChart(), 40, 'The chart agrees with the figure')
  assert.match(figure('revenue').basis ?? '', /paid/)
  assert.equal(db.countRecords('rental').orders, undefined)

  // A workflow that saves the customer copies the mapped values, not a made-up title.
  const blueprint = normalizeBlueprint(rawPresetBlueprint('ecommerce'))
  const customers = blueprint.collections.find((c) => c.key === 'customers')!
  blueprint.workflows = [{
    key: 'save_customer', name: 'Save customer', description: '', enabled: true, trigger: { collection: 'orders', event: 'created', toStatus: null },
    actions: [{ type: 'create_record', collection: 'customers', field: null, value: '{"name":"{{customer_name}}","email":"{{customer_email}}"}', message: null }, { type: 'notify', collection: null, field: null, value: null, message: 'Order from {{customer_name}}: ${{total}}' }],
  }]
  db.provisionProject({ projectId: 'flow', ownerId: 'owner', spec: null, blueprint })
  for (let i = 0; i < 2; i++) assert.ok(submit('flow', 'orders', { customer_name: 'Eve', customer_email: 'eve@example.com', total: 5 }).ok)
  assert.ok(db.listEvents('flow', 0).some((e) => e.summary === 'Order from Eve: $5.00'), 'One currency symbol, and the total')
  const saved = db.listRecords('flow', 'customers', {})
  assert.equal(saved.total, 1, 'The same customer is saved once')
  assert.equal(saved.rows[0][customers.titleField], 'Eve')

  // One status for payment and delivery: a paid order that ships is still revenue.
  const single = normalizeBlueprint(rawPresetBlueprint('ecommerce'))
  const orders = single.collections.find((c) => c.key === 'orders')!
  orders.fields = orders.fields.filter((f) => f.key !== 'payment_status')
  orders.fields.find((f) => f.key === orders.statusField)!.options = ['pending', 'paid', 'shipped', 'refunded']
  for (const m of single.metrics) if (m.key === 'revenue') m.filter = { field: orders.statusField!, equals: 'paid' }
  db.provisionProject({ projectId: 'single', ownerId: 'owner', spec: null, blueprint: single })
  const placed = db.createRecord('single', 'orders', { customer_name: 'Fay', total: 30, [orders.statusField!]: 'pending' }, 'dashboard')
  const takings = () => computeMetrics('single').metrics.find((m) => m.key === 'revenue')!.value
  for (const [status, value] of [['pending', 0], ['paid', 30], ['shipped', 30], ['refunded', 0]] as const) {
    db.updateRecord('single', 'orders', placed.id, { [orders.statusField!]: status }, 'dashboard')
    assert.equal(takings(), value, status)
  }

  // A visitor cannot send an order in as already paid, even where an older project allowed it.
  orders.fields.find((f) => f.key === orders.statusField)!.publicWritable = true
  const forged = validateRecord(orders, { customer_name: 'Gil', total: 999, [orders.statusField!]: 'paid' }, { mode: 'create', public: true })
  assert.equal(forged.data[orders.statusField!], 'pending')

  // Samples: only on request, recognisable, hidden from the website, and removed without a trace.
  const real = db.countRecords('shop')
  const added = db.loadSamples('shop', sampleRows(db.getMeta('shop')!.blueprint))
  assert.ok(added > 20)
  assert.equal(db.countSamples('shop'), added)
  assert.throws(() => db.loadSamples('shop', {}), /already loaded/)
  assert.equal(db.listRecords('shop', 'orders', { limit: 500 }).rows.filter((r) => !r._sample).length, 1)
  assert.equal(db.listRecords('shop', 'products', { publicOnly: true }).total, 0)
  const product = db.createRecord('shop', 'products', { name: 'Test', stock: 5 })
  db.withSamples('shop', () => {
    const record = db.createRecord('shop', 'orders', { customer_name: 'Test customer', product: 'Test', total: 1 }, 'website')
    runWorkflows('shop', { kind: 'created', collection: 'orders', record, source: 'website' })
  })
  assert.equal(db.getRecord('shop', 'products', product.id)!.stock, 5, 'A test entry never changes a real record')
  assert.equal(db.countSamples('shop') > added, true)
  db.removeSamples('shop')
  assert.equal(db.countSamples('shop'), 0)
  assert.deepEqual(db.countRecords('shop'), { ...real, products: real.products + 1 })
  assert.ok(!db.listEvents('shop', 0, 500).some((e) => e.summary.includes('Test customer')))
  assert.equal(db.getRecord('shop', 'orders', order.record.id)!.total, 40)
  assert.ok(db.deleteRecord('shop', 'orders', order.record.id))
  assert.equal(db.getRecord('shop', 'orders', order.record.id), null)

  // Every preset accepts its samples, so the button never half-works.
  provision('cafe', 'restaurant', [])
  assert.ok(db.loadSamples('cafe', sampleRows(db.getMeta('cafe')!.blueprint)) > 20)

  // Cost is only stated when the price is known.
  const usage = addUsage(addUsage(null, 'gpt-6-luna', { inputTokens: 10_000, outputTokens: 10_000 }), 'gpt-6-luna', { inputTokens: 0, outputTokens: 10_000 })!
  assert.equal(usage.outputTokens, 20_000)
  assert.equal(usage.costUsd!.toFixed(4), '0.0110')
  assert.match(describeUsage(addUsage(usage, 'some-other-model', { inputTokens: 5, outputTokens: 5 })), /price unknown/)

  for (const id of ['rental', 'shop', 'cafe', 'flow', 'single']) db.closeProject(id)
  console.log('platform-check ok: empty start, form alignment and sync, validation, persistence, isolation, samples, revenue rules, usage')
}

void check()
  .catch((error) => { console.error(error); process.exitCode = 1 })
  .finally(() => fs.rmSync(process.env.EVOSTACK_PLATFORM_DIR!, { recursive: true, force: true }))
