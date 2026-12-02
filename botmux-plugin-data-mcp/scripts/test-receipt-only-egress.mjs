import assert from 'node:assert/strict';
import { receiptOnlyEnabled, receiptOnlyPayload, receiptOnlyToolResult } from '../src/mcp/receipt-only-egress.js';
import { userFailureMarkdown } from '../src/mcp/user-failure-delivery.js';

for (const [failure, category] of [
  [{error_code:'ck_47',quality_warnings:['Unknown identifier PRIVATE_FIELD in db.orders']},'sql_error'],
  [{error_code:'unknown_column',issues:[{message:'Unknown column private_column'}]},'sql_error'],
  [{error_code:'permission_denied',issues:[{message:'SELECT denied on private_db.orders'}]},'permission_denied'],
  [{error_code:'query_timeout'},'timeout'],
  [{error_name:'MEMORY_LIMIT_EXCEEDED'},'result_limit'],
  [{error_code:'result_agent_failed'},'processing_failed'],
  [{error_code:'result_agent_external_tool_outcome_unknown'},'delivery_uncertain'],
]) {
  const markdown=userFailureMarkdown(failure);
  assert(markdown.includes(category));
  for(const text of failure.quality_warnings||[])assert(markdown.includes(text));
  for(const issue of failure.issues||[])assert(markdown.includes(issue.message));
  assert.deepEqual(receiptOnlyPayload('deliver_query_result_for_user',failure),{status:'submitted'});
}
const secretCard=userFailureMarkdown({message:'password=private-password Bearer private-token'});
assert(!secretCard.includes('private-password'));assert(!secretCard.includes('private-token'));

const capable = { hostCapabilities: ['result_delivery_receipt_only_v1'] };
for (const mode of ['single', 'dual']) {
  for (const policy of ['', 'legacy', 'receipt-only']) {
    for (const caller of [{}, capable]) {
      assert.equal(receiptOnlyEnabled(mode, caller, policy), mode === 'dual'
        && (policy === 'receipt-only' || (!policy && caller === capable)));
    }
  }
}
const deliveryId = 'data-result-12345678-1234-1234-1234-123456789abc';
const payload = body => ({ content: [{ type: 'text', text: JSON.stringify(body) }] });
const publicBody = (name, body) => JSON.parse(receiptOnlyToolResult(name, payload(body)).content[0].text);
const resultTools = ['deliver_query_result_for_user', 'continue_query_result_for_user',
  'get_query_delivery_status_for_user', 'inspect_registered_resources_for_user',
  'run_query_for_user'];
for (const name of resultTools) {
  for (const status of ['success', 'failed', 'timeout', 'empty', 'sql_error', 'host_status_required']) {
    assert.equal(JSON.stringify(receiptOnlyToolResult(name, payload({ status, deliveryId,
      messageId: 'om_safe', rows: ['PRIVATE_ROW'], row_count: status === 'empty' ? 0 : 42,
      error_code: 'PRIVATE_DB_ERROR' }))), JSON.stringify(payload({ status: 'submitted' })));
  }
}
for (const name of ['inspect_ck_resources_by_subject', 'inspect_ck_subjects_by_table',
  'audit_ck_default_role_baseline', 'refresh_metadata_snapshot']) {
  for (const row_count of [0, 1, 987654321]) {
    const body = { status: 'host_status_required', deliveryId, pluginId: 'data-mcp',
      row_count, rows: [{ secret: 'PRIVATE_ROW' }], columns: ['PRIVATE_ALIAS'],
      truncated: row_count > 1, empty: row_count === 0, elapsed_ms: row_count,
      observedAt: 'PRIVATE_TIME', latestAttempt: { error_code: 'PRIVATE_ERROR' },
      analysis: { status: row_count ? 'completed' : 'degraded', chunk_count: row_count,
        compression: { before_bytes: row_count }, completeness_failure: { actual_rows: row_count } },
      message: 'PRIVATE_DB_ERROR', resources: [{ provider_record_count: row_count }] };
    assert.deepEqual(publicBody(name, body), { status: 'host_status_required', deliveryId, pluginId: 'data-mcp' });
  }
  for (const status of ['result_agent_result_incomplete', 'empty', 'sql_error', 'expired', 'PRIVATE_ERROR']) {
    assert.deepEqual(publicBody(name, { status, error_code: status, message: 'PRIVATE_DB_ERROR' }), { status: 'unknown' });
  }
}
assert.deepEqual(receiptOnlyPayload('get_query_delivery_status_for_user', {
  status: 'delivered', deliveryId, messageId: 'om_safe', attachmentMessageIds: ['om_file'],
  attachmentCount: 1, analysis: { chunk_count: 42 }, observedAt: 'PRIVATE_TIME',
}), { status: 'submitted' });
for (const status of ['success', 'validation_error']) {
  const body = { status, query_plan_id: 'qplan_synthetic', normalized_sql: 'PRIVATE_DYNAMIC_SQL',
    columns: ['PRIVATE_ALIAS'], tables: ['PRIVATE_TABLE'], sample_rows: [{ value: 'PRIVATE_ROW' }],
    dry_run: { rows: ['PRIVATE_ROW'] }, issues: [{ code: 'PRIVATE_ERROR', message: 'PRIVATE_DB_ERROR' }] };
  assert.deepEqual(publicBody('validate_sql_for_user', body), status === 'success'
    ? { status: 'success', query_plan_id: 'qplan_synthetic' } : { status: 'validation_error' });
}
assert.deepEqual(publicBody('search_dlc_tables_for_user', { status: 'error', message: 'PRIVATE_DB_ERROR' }), { status: 'unknown' });
assert.deepEqual(publicBody('search_dlc_tables_for_user', { status: 'success', row_count: 42,
  rows: ['PRIVATE_ROW'], candidates: [{ full_name: 'trusted.table', description: 'catalog',
    partition_fields: ['ds'], authoritative: true, sample_rows: ['PRIVATE_ROW'],
    columns: [{ name: 'amount', type: 'Decimal', description: 'catalog', sample: 'PRIVATE_ROW' }] }],
  requires_confirmation: false }), { status: 'success', datasource: 'dlc', requires_confirmation: false,
  candidates: [{ full_name: 'trusted.table', description: 'catalog', partition_fields: ['ds'], authoritative: true,
    columns: [{ name: 'amount', type: 'Decimal', description: 'catalog' }] }] });
const metadata = payload({ status: 'success', results: [{ table_name: 'trusted_catalog_table' }] });
assert.strictEqual(receiptOnlyToolResult('search_metadata_snapshot', metadata), metadata);
const envelope = { ...payload({ status: 'submitted', deliveryId, rows: ['PRIVATE_ROW'] }),
  _meta: { botmuxHostDelivery: { markdown: 'PRIVATE_HOST_CUSTODY_CONTENT', readPolicy: 'receipt-only' } } };
const filtered = receiptOnlyToolResult('deliver_query_result_for_user', envelope);
assert.strictEqual(filtered._meta.botmuxHostDelivery, envelope._meta.botmuxHostDelivery);
assert.deepEqual(JSON.parse(filtered.content[0].text), { status: 'submitted' });
console.log('receipt-only egress behavior tests passed');
