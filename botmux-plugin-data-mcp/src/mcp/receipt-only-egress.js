const CATALOG_TOOLS = new Set([
  'data_mcp_identity_probe', 'data_mcp_query_plan', 'search_metadata_snapshot',
]);
const SAFE_STATUSES = new Set([
  'submitted', 'pending', 'delivered', 'failed', 'unknown', 'host_status_required',
]);
const SUBMISSION_TOOLS = new Set([
  'run_query_for_user', 'deliver_query_result_for_user', 'continue_query_result_for_user',
  'get_query_delivery_status_for_user', 'inspect_registered_resources_for_user',
]);

function catalogFields(value, fields) {
  return Object.fromEntries(fields.flatMap(key => typeof value?.[key] === 'string'
    ? [[key, value[key]]] : []));
}

function dlcCatalog(body) {
  return {
    status: 'success', datasource: 'dlc',
    candidates: (Array.isArray(body.candidates) ? body.candidates : []).map(table => ({
      ...catalogFields(table, ['full_name', 'description']),
      partition_fields: (Array.isArray(table?.partition_fields) ? table.partition_fields : [])
        .filter(value => typeof value === 'string'),
      columns: (Array.isArray(table?.columns) ? table.columns : []).map(column =>
        catalogFields(column, ['name', 'type', 'description'])),
      authoritative: table?.authoritative === true,
    })),
    requires_confirmation: body.requires_confirmation === true,
  };
}

export function receiptOnlyEnabled(modelMode, caller, policy = '') {
  return modelMode === 'dual' && (policy === 'receipt-only'
    || (!policy && Array.isArray(caller?.hostCapabilities)
      && caller.hostCapabilities.includes('result_delivery_receipt_only_v1')));
}

export function receiptOnlyPayload(name, body) {
  if (SUBMISSION_TOOLS.has(name)) return { status: 'submitted' };
  if (name === 'validate_sql_for_user') {
    return body?.status === 'success' && typeof body.query_plan_id === 'string'
      ? { status: 'success', query_plan_id: body.query_plan_id }
      : { status: 'validation_error' };
  }
  const result = { status: SAFE_STATUSES.has(body?.status) ? body.status : 'unknown' };
  if (/^data-(?:result(?:-error)?|followup)-[a-f0-9-]{36}$/.test(body?.deliveryId ?? '')) {
    result.deliveryId = body.deliveryId;
  }
  if (body?.status === 'host_status_required') result.pluginId = body.pluginId;
  if (/^om_[A-Za-z0-9_-]{1,200}$/.test(body?.messageId ?? '')) result.messageId = body.messageId;
  if (Array.isArray(body?.attachmentMessageIds)) {
    const references = body.attachmentMessageIds.filter(value => /^om_[A-Za-z0-9_-]{1,200}$/.test(value));
    if (references.length) result.attachmentMessageIds = references;
  }
  return result;
}

export function receiptOnlyToolResult(name, result) {
  if (CATALOG_TOOLS.has(name)) return result;
  let body;
  try { body = JSON.parse(result?.content?.[0]?.text); } catch { body = {}; }
  if (name === 'search_dlc_tables_for_user' && body?.status === 'success') {
    return { content: [{ type: 'text', text: JSON.stringify(dlcCatalog(body)) }] };
  }
  return {
    content: [{ type: 'text', text: JSON.stringify(receiptOnlyPayload(name, body)) }],
    ...(result?._meta?.botmuxHostDelivery ? { _meta: { botmuxHostDelivery: result._meta.botmuxHostDelivery } } : {}),
  };
}
