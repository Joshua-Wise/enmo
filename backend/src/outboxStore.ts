/**
 * The notifications outbox in the database (docs/adr/0008): queue the Incident changes that are
 * emailed, report how sending goes, and prune what has been dealt with. The sender that claims
 * and marks the rows is notifier.ts; the rules are in outbox.ts.
 */
import type { Pool, PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import type { ConditionLevel } from './conditions';
import type { ChangedIncident } from './incidentStore';
import { isBench, notificationKinds, reminderDue } from './outbox';

/** A pool or one of its connections: anything that runs a statement. */
type Db = Pool | PoolConnection;

/** How long a sent or given-up notification is kept, for the Settings status, before retention removes it. */
export const NOTIFICATION_KEEP_DAYS = 7;

interface ChangedRow extends RowDataPacket {
  id: number;
  deviceId: number;
  level: ConditionLevel;
  campusShortcode: string;
}

interface SegmentLevelRow extends RowDataPacket {
  incidentId: number;
  level: ConditionLevel;
}

/**
 * Queue the notifications these incident changes call for (outbox.ts), due at once. Call it on
 * the connection that saved the changes, inside their transaction, holding the Device's row lock,
 * so the change and its email commit or roll back together. The caller skips it while
 * notifications are off. Returns how many rows it wrote.
 */
export async function enqueueNotifications(db: Db, changed: ChangedIncident[], at: Date): Promise<number> {
  if (changed.length === 0) return 0;
  const ids = changed.map((c) => c.id);
  const [incidents] = await db.query<ChangedRow[]>(
    `SELECT i.id, i.device_id AS deviceId, i.worst_level AS level, c.shortcode AS campusShortcode
     FROM incidents i JOIN devices d ON d.id = i.device_id JOIN campuses c ON c.id = d.campus_id
     WHERE i.id IN (?)`,
    [ids],
  );
  const byId = new Map(incidents.map((i) => [i.id, i]));
  // Only a level change needs the segments: whether this step raised the worst level.
  const levelChanges = changed.filter((c) => c.change === 'level').map((c) => c.id);
  const segmentLevels = new Map<number, ConditionLevel[]>();
  if (levelChanges.length > 0) {
    const [segments] = await db.query<SegmentLevelRow[]>(
      'SELECT incident_id AS incidentId, level FROM incident_segments WHERE incident_id IN (?) ORDER BY incident_id, started_at, id',
      [levelChanges],
    );
    for (const s of segments) segmentLevels.set(s.incidentId, [...(segmentLevels.get(s.incidentId) ?? []), s.level]);
  }
  const rows: unknown[][] = [];
  for (const { id, change, created } of changed) {
    const incident = byId.get(id);
    if (incident === undefined) continue;
    const kinds = notificationKinds({ change, created, level: incident.level, segmentLevels: segmentLevels.get(id) ?? [], campusShortcode: incident.campusShortcode });
    for (const kind of kinds) rows.push([id, incident.deviceId, kind, incident.level, at, at]);
  }
  if (rows.length === 0) return 0;
  await db.query('INSERT INTO notifications (incident_id, device_id, kind, level, created_at, next_attempt_at) VALUES ?', [rows]);
  return rows.length;
}

/**
 * Queue the opening of every incident a Device has open that was never emailed as opened: what a move
 * off the Bench calls for, since nothing is queued there and an open incident does not open again.
 * Call it inside the move's transaction, holding the Device's row lock. Reminders count from here.
 */
export async function enqueueOpenIncidents(db: Db, deviceId: number, at: Date): Promise<number> {
  const [open] = await db.query<(RowDataPacket & { id: number })[]>(
    `SELECT i.id FROM incidents i WHERE i.device_id = ? AND i.ended_at IS NULL
       AND NOT EXISTS (SELECT 1 FROM notifications n WHERE n.incident_id = i.id AND n.kind = 'opened')
     ORDER BY i.started_at, i.id`,
    [deviceId],
  );
  if (open.length === 0) return 0;
  await db.query('UPDATE incidents SET last_reminded_at = ? WHERE id IN (?)', [at, open.map((i) => i.id)]);
  return enqueueNotifications(db, open.map(({ id }) => ({ id, change: 'opened', created: false })), at);
}

interface RemindableRow extends RowDataPacket {
  id: number;
  deviceId: number;
  level: ConditionLevel;
  startedAt: Date;
  lastRemindedAt: Date | null;
  campusShortcode: string;
}

const SELECT_REMINDABLE = `
  SELECT i.id, i.device_id AS deviceId, i.worst_level AS level, i.started_at AS startedAt,
         i.last_reminded_at AS lastRemindedAt, c.shortcode AS campusShortcode
  FROM incidents i JOIN devices d ON d.id = i.device_id JOIN campuses c ON c.id = d.campus_id
  WHERE i.ended_at IS NULL AND i.acknowledged_at IS NULL AND COALESCE(i.last_reminded_at, i.started_at) <= ?`;

/**
 * Queue a `reminder` for each open, unacknowledged Incident a whole period past its start or its
 * last reminder (outbox.ts, reminderDue), Bench Devices aside. One query finds the candidates;
 * each Device's are then rechecked and queued in one transaction under its row lock, the lock
 * ingest and the Offline sweep take, with the incident rows locked too, so an acknowledgement or
 * a close landing meanwhile wins. `last_reminded_at` moves on in the same transaction, so a
 * reminder is queued once per period. The caller runs it only while notifications and reminders
 * are on. Returns how many it queued.
 */
export async function enqueueReminders(pool: Pool, periodMs: number, now: Date): Promise<number> {
  if (periodMs <= 0) return 0;
  const cutoff = new Date(now.getTime() - periodMs);
  const [candidates] = await pool.query<RemindableRow[]>(SELECT_REMINDABLE, [cutoff]);
  const devices = [...new Set(candidates.filter((c) => !isBench(c.campusShortcode)).map((c) => c.deviceId))];
  let queued = 0;
  for (const deviceId of devices) {
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      await conn.query('SELECT id FROM devices WHERE id = ? FOR UPDATE', [deviceId]);
      const [incidents] = await conn.query<RemindableRow[]>(`${SELECT_REMINDABLE} AND i.device_id = ? FOR UPDATE OF i`, [cutoff, deviceId]);
      const rows: unknown[][] = [];
      for (const incident of incidents) {
        if (isBench(incident.campusShortcode)) continue;
        const due = reminderDue(incident.startedAt, incident.lastRemindedAt, now, periodMs);
        if (due === null) continue;
        rows.push([incident.id, deviceId, 'reminder', incident.level, now, now]);
        await conn.query('UPDATE incidents SET last_reminded_at = ? WHERE id = ?', [due, incident.id]);
      }
      if (rows.length > 0) {
        await conn.query('INSERT INTO notifications (incident_id, device_id, kind, level, created_at, next_attempt_at) VALUES ?', [rows]);
      }
      await conn.commit();
      queued += rows.length;
    } catch (error) {
      await conn.rollback();
      throw error;
    } finally {
      conn.release();
    }
  }
  return queued;
}

/**
 * Drop the reminders among `ids` (claimed by the sender) whose incident has since been
 * acknowledged or has ended: someone is on it, or the closing email says it is over. Returns the
 * ids dropped.
 */
export async function dropStaleReminders(db: Db, ids: number[]): Promise<number[]> {
  if (ids.length === 0) return [];
  const [stale] = await db.query<(RowDataPacket & { id: number })[]>(
    `SELECT n.id FROM notifications n JOIN incidents i ON i.id = n.incident_id
     WHERE n.id IN (?) AND n.kind = 'reminder' AND (i.acknowledged_at IS NOT NULL OR i.ended_at IS NOT NULL)`,
    [ids],
  );
  const dropped = stale.map((r) => r.id);
  if (dropped.length > 0) await db.query('DELETE FROM notifications WHERE id IN (?)', [dropped]);
  return dropped;
}

/** How sending goes, as Settings shows it. */
export interface OutboxStatus {
  /** Waiting to be sent, retries and those quiet hours hold included. */
  pending: number;
  /** Of those, the warnings quiet hours hold, and when the last of them goes; null when none are held. */
  held: { count: number; until: Date } | null;
  /** Given up on after a day of retries, within the last NOTIFICATION_KEEP_DAYS. */
  failed: number;
  /** The last email the relay took, and its subject. */
  lastSent: { at: Date; subject: string } | null;
  /** The last try the relay refused or could not be reached for, and why. */
  lastFailure: { at: Date; error: string } | null;
  /** The last try for each recipient list (outbox.ts, listKey) tried within NOTIFICATION_KEEP_DAYS, by its key. */
  lastByList: Map<string, ListResult>;
}

/** How the last try for one recipient list went: the subject the relay took, or why it did not. */
export type ListResult = { at: Date; sent: true; subject: string } | { at: Date; sent: false; error: string };

interface CountsRow extends RowDataPacket {
  pending: number | string | null;
  failed: number | string | null;
}

interface HeldRow extends RowDataPacket {
  count: number | string;
  until: Date | null;
}

interface SentRow extends RowDataPacket {
  at: Date;
  subject: string;
}

interface FailureRow extends RowDataPacket {
  at: Date;
  error: string;
  failedAt: Date | null;
}

interface TryRow extends RowDataPacket {
  recipients: string;
  at: Date;
  sentAt: Date | null;
  subject: string | null;
  error: string | null;
  failedAt: Date | null;
}

const givenUp = (error: string, failedAt: Date | null): string => (failedAt === null ? error : `Given up after a day of retries: ${error}`);

/** What the outbox says about sending at `now`: read from its rows, so a restart keeps it. */
export async function outboxStatus(db: Db, now: Date = new Date()): Promise<OutboxStatus> {
  const [[counts]] = await db.query<CountsRow[]>(
    'SELECT SUM(sent_at IS NULL AND failed_at IS NULL) AS pending, SUM(failed_at IS NOT NULL) AS failed FROM notifications',
  );
  // Held: quiet hours have not yet let them go the first time. One they held again after a failed try counts as pending.
  const [[held]] = await db.query<HeldRow[]>(
    'SELECT COUNT(*) AS count, MAX(not_before) AS until FROM notifications WHERE sent_at IS NULL AND failed_at IS NULL AND not_before > ?',
    [now],
  );
  const [sent] = await db.query<SentRow[]>(
    'SELECT sent_at AS at, subject FROM notifications WHERE sent_at IS NOT NULL ORDER BY sent_at DESC, id DESC LIMIT 1',
  );
  const [failures] = await db.query<FailureRow[]>(
    `SELECT last_attempt_at AS at, last_error AS error, failed_at AS failedAt FROM notifications
     WHERE last_error IS NOT NULL ORDER BY last_attempt_at DESC, id DESC LIMIT 1`,
  );
  const failure = failures[0];
  // Newest first, so the first row seen for a list is its last try. A week of rows at most.
  const [tries] = await db.query<TryRow[]>(
    `SELECT recipients, last_attempt_at AS at, sent_at AS sentAt, subject, last_error AS error, failed_at AS failedAt FROM notifications
     WHERE recipients IS NOT NULL AND last_attempt_at IS NOT NULL ORDER BY last_attempt_at DESC, id DESC`,
  );
  const lastByList = new Map<string, ListResult>();
  for (const t of tries) {
    if (lastByList.has(t.recipients)) continue;
    // A row the relay took was marked at its last try; one it never took keeps the error of that try.
    lastByList.set(
      t.recipients,
      t.sentAt !== null ? { at: t.at, sent: true, subject: t.subject ?? '' } : { at: t.at, sent: false, error: givenUp(t.error ?? '', t.failedAt) },
    );
  }
  return {
    pending: Number(counts.pending ?? 0),
    held: held.until === null || Number(held.count) === 0 ? null : { count: Number(held.count), until: held.until },
    failed: Number(counts.failed ?? 0),
    lastSent: sent[0] === undefined ? null : { at: sent[0].at, subject: sent[0].subject },
    lastFailure: failure === undefined ? null : { at: failure.at, error: givenUp(failure.error, failure.failedAt) },
    lastByList,
  };
}

/**
 * Remove every notification sent or given up on before `cutoff`. Pending ones stay however old:
 * they go with their Incident (Reset history, retention) or once they are sent. Returns how many went.
 */
export async function deleteNotificationsBefore(db: Db, cutoff: Date): Promise<number> {
  const [result] = await db.query<ResultSetHeader>('DELETE FROM notifications WHERE sent_at < ? OR failed_at < ?', [cutoff, cutoff]);
  return result.affectedRows;
}
