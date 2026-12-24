export function prepareAuditStatement(
  db: D1Database,
  params: {
    actor: string;
    action: string;
    entityType: string;
    entityId: string;
    summary: string;
    requestId: string;
    createdAt?: string;
  },
): D1PreparedStatement {
  const id = `aud_${crypto.randomUUID().slice(0, 12)}`;
  const createdAt = params.createdAt ?? new Date().toISOString();
  return db
    .prepare(
      `INSERT INTO audit_events (id, actor, action, entity_type, entity_id, summary, request_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      id,
      params.actor,
      params.action,
      params.entityType,
      params.entityId,
      params.summary.slice(0, 240),
      params.requestId,
      createdAt,
    );
}
