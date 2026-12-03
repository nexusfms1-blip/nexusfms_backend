const assert = require('assert');
const fs = require('fs');
const path = require('path');

const {
  buildWorkReference,
  addressesMatchForDedup,
} = require('../utils/workReference');

// 1. Reference WITH external reference number
const withRef = buildWorkReference({
  reference: '76680',
  senderEmail: 'lettings@martinco.co.uk',
  address: '12 High Street, Birmingham B31 2AB',
  issue: 'Kitchen Cupboards Peeling Away',
  defaultJobNumber: 'JOB-2026-9999',
});
assert.strictEqual(withRef, '76680 / martinco - B31 - Kitchen Cupboards Peeling Away');

// 2. Reference WITHOUT external reference number (uses Agent, NOT JOB-2026-...)
const withoutRef = buildWorkReference({
  reference: '',
  senderEmail: 'mason.kelly@haart.co.uk',
  address: '123 Salmons Wharf, B15 1AA',
  issue: 'Leaking Kitchen Tap',
  defaultJobNumber: 'JOB-2026-9999',
});
assert.strictEqual(withoutRef, 'haart - B15 - Leaking Kitchen Tap');
assert.ok(!withoutRef.includes('JOB-2026-'), 'Must not fall back to JOB-2026 when agent is present');

// 3. Normalized address matching (30-day dedup)
assert.strictEqual(
  addressesMatchForDedup('105 Stonedale, Sutton Hill, Telford, TF7 4AW', '105 stonedale telford tf74aw'),
  true,
  'Same house number + postcode must match despite punctuation/case/spacing'
);
assert.strictEqual(
  addressesMatchForDedup('105 Stonedale, Telford TF7 4AW', '106 Stonedale, Telford TF7 4AW'),
  false,
  'Different house number on same postcode must NOT match'
);

// 4. n8n workflow JSON structure & unread gate
const wfPath = path.join(__dirname, '..', 'n8n-workflows', 'Nexus_Inbound_Email_Work_Orders.json');
const wf = JSON.parse(fs.readFileSync(wfPath, 'utf8'));
const successNode = wf.nodes.find((n) => n.id === 'node-check-backend-success');
assert.ok(successNode.parameters.conditions.boolean[0].value1.includes('!$json.body?.skipped'), 'n8n must leave skipped emails UNREAD');

console.log('ALL ISSUE 4 TESTS PASSED (5/5 assertions)');

