import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { Pool, PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { createTestPool, resetDatabase } from './helpers/database';
import { latestReadingOf } from '../src/incidentStore';
import { latestAllowed } from '../src/latestReading';

const NOW = new Date('2026-10-05T17:00:00Z');
const DAY_MS = 86_400_000;

/** Every table access in an EXPLAIN FORMAT=JSON plan. */
const tablesIn = (node: unknown, found: Record<string, unknown>[] = []): Record<string, unknown>[] => {
  if (Array.isArray(node)) node.forEach((n) => tablesIn(n, found));
  else if (node !== null && typeof node === 'object') {
    const record = node as Record<string, unknown>;
    if (typeof record.table_name === 'string' && typeof record.access_type === 'string') found.push(record);
    Object.values(record).forEach((n) => tablesIn(n, found));
  }
  return found;
};

describe("a Device's latest Reading, stepping back (latestReadingOf)", () => {
  let pool: Pool;
  const ids: Record<string, number> = {};

  before(async () => {
    pool = createTestPool();
    await resetDatabase(pool);
    const [campus] = await pool.query<ResultSetHeader>("INSERT INTO campuses (name, shortcode) VALUES ('Plan High', 'PH')");
    for (const hostname of ['ESP_LATE01', 'ESP_LATE02', 'ESP_LATE03']) {
      const [d] = await pool.query<ResultSetHeader>("INSERT INTO devices (hostname, campus_id, closet) VALUES (?, ?, 'IDF 1')", [hostname, campus.insertId]);
      ids[hostname] = d.insertId;
    }
    // Thirty days, one Reading every ten minutes, for two of them; the third has none.
    const start = NOW.getTime() - 30 * DAY_MS;
    for (const hostname of ['ESP_LATE01', 'ESP_LATE02']) {
      const rows = Array.from({ length: 30 * 144 }, (_, i) => [ids[hostname], 70 + (i % 7), 40, new Date(start + i * 600_000)]);
      await pool.query('INSERT INTO readings (device_id, temp_f, humidity, recorded_at) VALUES ?', [rows]);
    }
    // The first one's last second holds two Readings, and one more is stamped an hour ahead of the clock.
    const last = new Date(start + (30 * 144 - 1) * 600_000);
    await pool.query('INSERT INTO readings (device_id, temp_f, humidity, recorded_at) VALUES ?', [
      [
        [ids.ESP_LATE01, 98, 41, last],
        [ids.ESP_LATE01, 99, 42, last],
        [ids.ESP_LATE01, 120, 43, new Date(NOW.getTime() + 3_600_000)],
      ],
    ]);
    await pool.query('ANALYZE TABLE readings');
  });
  after(() => pool.end());

  /** The connection latestReadingOf is given, recording what it asks. */
  const recording = (asked: string[]) =>
    ({
      query: (sql: string, params: unknown[]) => {
        asked.push(sql);
        return pool.query(sql, params);
      },
    }) as unknown as PoolConnection;

  test('is the latest, then the one before it, passing over a future one', async () => {
    const conn = recording([]);
    assert.equal((await latestReadingOf(conn, ids.ESP_LATE01, NOW))?.tempF, 99);
    assert.equal((await latestReadingOf(conn, ids.ESP_LATE01, NOW, 1))?.tempF, 98);
    assert.equal(await latestReadingOf(conn, ids.ESP_LATE03, NOW), null);
  });

  // In one step, asked for humidity, which the index lacks, MySQL read about 20,000 pages to
  // return two rows on every Reading: more, the more Readings it expected in the range.
  test('finds the id on the index alone, then its row by primary key', async () => {
    const asked: string[] = [];
    await latestReadingOf(recording(asked), ids.ESP_LATE01, NOW, 1);
    const [[{ EXPLAIN: plan }]] = await pool.query<RowDataPacket[]>(`EXPLAIN FORMAT=JSON ${asked[0]}`, [ids.ESP_LATE01, latestAllowed(NOW), 1]);
    const tables = tablesIn(JSON.parse(plan as string));
    const scan = tables.find((t) => t.key === 'ix_readings_device_recorded_temp');
    assert.ok(scan, plan as string);
    assert.equal(scan.using_index, true, plan as string);
    const row = tables.find((t) => t.key === 'PRIMARY');
    assert.ok(row, plan as string);
    assert.equal(row.access_type, 'eq_ref', plan as string);
  });
});
