import {
  SAFE_PRIORITIES, SAFE_STATUSES, authenticateAssistant, customerIdFromUrl, executeWrite,
  isIsoDate, isUuid, json, readBody, restGet, validateKeys, validateText, type AssistantContext,
} from '../../_lib';

export const config = { runtime: 'edge' };

const BUSINESS_TYPES = new Set(['25H/AI', 'Trade', 'Workforce/Technical Services', 'Ecommerce', 'Other']);

/**
 * Invoice drafts and Business Solutions customers still find their CRM customer by the exact name (no customer_id FK).
 * Renaming such a customer would hide those records from its profile, so the rename is refused until they are re-linked.
 */
export async function nameLinkedRecords(ctx: AssistantContext, customerId: string): Promise<{ ok: true; invoices: number; services: number } | { ok: false; response: Response }> {
  const current = await restGet<any[]>(ctx, `crm_customers?select=customer_name&id=eq.${customerId}&limit=1`);
  if (!current.ok) return current;
  const name = String(current.data[0]?.customer_name ?? '');
  if (!name) return { ok: true, invoices: 0, services: 0 };
  const q = encodeURIComponent(name);
  const [invoices, services] = await Promise.all([
    restGet<any[]>(ctx, `invoice_drafts?select=id&customer_name=eq.${q}&limit=50`),
    restGet<any[]>(ctx, `service_customers?select=id&customer_name=eq.${q}&limit=50`),
  ]);
  if (!invoices.ok) return invoices;
  if (!services.ok) return services;
  return { ok: true, invoices: invoices.data.length, services: services.data.length };
}

export default async function handler(request: Request): Promise<Response> {
  if (request.method !== 'POST') return json({ ok: false, error: 'method_not_allowed' }, 405);
  const auth = await authenticateAssistant(request);
  if (!auth.ok) return auth.response;
  const customerId = customerIdFromUrl(request);
  if (!isUuid(customerId)) return json({ ok: false, error: 'invalid_customer_id' }, 400);
  const parsed = await readBody(request);
  if (!parsed.ok) return parsed.response;
  const invalidKeys = validateKeys(parsed.body, ['status', 'priority', 'notes', 'next_action', 'next_follow_up_at', 'country', 'business_type', 'customer_name']);
  if (invalidKeys) return invalidKeys;
  const { status, priority, notes, next_action: nextAction, next_follow_up_at: nextFollowUpAt, country, business_type: businessType, customer_name: customerName } = parsed.body;
  if (status !== undefined) {
    if (typeof status !== 'string' || !SAFE_STATUSES.has(status)) return json({ ok: false, error: 'unsafe_status' }, 422);
    return json({
      ok: false,
      error: 'confirmation_required',
      risk: 'medium',
      action_type: 'customer_status_update',
      preview_endpoint: '/api/assistant/actions/preview',
    }, 409);
  }
  if (priority !== undefined && (typeof priority !== 'string' || !SAFE_PRIORITIES.has(priority.toUpperCase()))) return json({ ok: false, error: 'invalid_priority' }, 422);
  if (notes !== undefined && !validateText(notes, 5000)) return json({ ok: false, error: 'invalid_notes' }, 422);
  if (nextAction !== undefined && !validateText(nextAction, 2000)) return json({ ok: false, error: 'invalid_next_action' }, 422);
  if (nextFollowUpAt !== undefined && nextFollowUpAt !== null && !isIsoDate(nextFollowUpAt)) return json({ ok: false, error: 'invalid_next_follow_up_at' }, 422);
  if (country !== undefined && (typeof country !== 'string' || !country.trim() || country.trim().length > 100)) return json({ ok: false, error: 'invalid_country' }, 422);
  if (businessType !== undefined && (typeof businessType !== 'string' || !BUSINESS_TYPES.has(businessType))) return json({ ok: false, error: 'invalid_business_type' }, 422);
  if (customerName !== undefined && (typeof customerName !== 'string' || !customerName.trim() || customerName.trim().length > 300)) return json({ ok: false, error: 'invalid_customer_name' }, 422);
  if (typeof priority === 'string') parsed.body.priority = priority.toUpperCase();
  if (typeof country === 'string') parsed.body.country = country.trim();
  if (typeof customerName === 'string') {
    parsed.body.customer_name = customerName.trim();
    const linked = await nameLinkedRecords(auth.ctx, customerId);
    if (!linked.ok) return linked.response;
    if (linked.invoices || linked.services) {
      return json({ ok: false, error: 'customer_name_linked_by_name', invoices: linked.invoices, service_customers: linked.services }, 409);
    }
  }
  return executeWrite(request, auth.ctx, 'customer_update', customerId, parsed.body);
}
