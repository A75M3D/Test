'use strict';
/** Local persistence on each phone (SQLite via expo-sqlite): settings,
 *  last known state snapshot, and the offline operation queue. */
import * as SQLite from 'expo-sqlite';

let db = null;
async function open() {
  if (!db) {
    db = await SQLite.openDatabaseAsync('clinic.db');
    await db.execAsync('CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT);');
  }
  return db;
}
export async function kvGet(key, fallback) {
  const d = await open();
  const row = await d.getFirstAsync('SELECT v FROM kv WHERE k = ?', [key]);
  try { return row ? JSON.parse(row.v) : fallback; } catch (e) { return fallback; }
}
export async function kvSet(key, value) {
  const d = await open();
  await d.runAsync('INSERT OR REPLACE INTO kv (k, v) VALUES (?, ?)', [key, JSON.stringify(value)]);
}
