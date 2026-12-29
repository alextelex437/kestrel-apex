// Sandbox entrypoint for predicted-crypto-week-02 (program/v1, Node 22, standard library only).
// Validates PREDICTED.json from /bot and copies it to /output. No network, no dependencies.

import { copyFileSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const BOT_DIR = process.env.MAKEFUN_BOT_DIR ?? '/bot';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

function fail(field: string, detail: string): never {
  console.error(`PREDICTED.json validation failed: ${field} ${detail}`);
  process.exit(1);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function requireObject(value: unknown, field: string): Record<string, unknown> {
  if (!isObject(value)) fail(field, 'must be a JSON object');
  return value;
}

function requireNonBlankString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    fail(field, 'must be a non-blank string');
  }
  return value;
}

function main(): void {
  const sourcePath = join(BOT_DIR, 'PREDICTED.json');
  let raw: string;
  try {
    raw = readFileSync(sourcePath, 'utf8');
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`PREDICTED.json could not be read from ${sourcePath}: ${message}`);
    process.exit(1);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`PREDICTED.json is not valid JSON: ${message}`);
    process.exit(1);
  }

  const root = requireObject(parsed, 'root');
  requireNonBlankString(root.handle, 'handle');

  const order = requireObject(root.order, 'order');
  const receipt = requireObject(root.receipt, 'receipt');

  const orderClientId = requireNonBlankString(order.client_order_id, 'order.client_order_id');
  if (!orderClientId.startsWith('mf1:')) {
    fail('order.client_order_id', "must start with 'mf1:'");
  }
  if (orderClientId.length <= 4) {
    fail('order.client_order_id', "must be longer than 4 characters");
  }

  const receiptClientId = requireNonBlankString(receipt.client_order_id, 'receipt.client_order_id');
  if (receiptClientId !== orderClientId) {
    fail('receipt.client_order_id', 'must equal order.client_order_id');
  }

  requireNonBlankString(receipt.signature, 'receipt.signature');
  requireNonBlankString(receipt.body_hash, 'receipt.body_hash');

  mkdirSync(OUTPUT_DIR, { recursive: true });
  const outPath = join(OUTPUT_DIR, 'PREDICTED.json');
  try {
    copyFileSync(sourcePath, outPath);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`PREDICTED.json could not be copied to ${outPath}: ${message}`);
    process.exit(1);
  }
}

main();
