#!/usr/bin/env node
/**
 * ABI Validation Script (#875, #1290)
 *
 * Validates that all ABI JSON files in /contracts/abis/ conform to the expected
 * schema and are internally consistent. Additionally (#1290) compares each
 * compiled contract's JSON ABI against the TypeScript client types used by the
 * backend so that ABI drift fails CI instead of silently producing malformed
 * transactions on-chain.
 *
 * Usage:
 *   ts-node scripts/validate-abis.ts
 *   # or via npm workspace:
 *   npm run abi:validate --workspace=apps/backend
 *
 * Exit code 0  — all ABIs valid and in sync with the TS client
 * Exit code 1  — one or more ABIs failed validation or drifted from the client
 */

import fs from 'fs';
import path from 'path';

// ─── Types ────────────────────────────────────────────────────────────────────

interface AbiField {
  name: string;
  type: string;
}

interface AbiType {
  fields?: AbiField[];
  enum?: string[];
}

interface AbiInput {
  name: string;
  type: string;
}

interface AbiOutput {
  type: string;
}

interface AbiFunction {
  name: string;
  inputs: AbiInput[];
  outputs: AbiOutput[];
}

interface AbiEvent {
  name: string;
  topics: string[];
}

interface AbiJson {
  contract_name: string;
  version: string;
  network: string;
  functions: AbiFunction[];
  types: { [key: string]: AbiType };
  events: AbiEvent[];
}

interface IndexContract {
  name: string;
  file: string;
}

interface AbiIndex {
  version: string;
  contracts: IndexContract[];
}

// ─── Config ───────────────────────────────────────────────────────────────────

const REPO_ROOT = path.resolve(__dirname, '..');
const ABI_DIR = path.join(REPO_ROOT, 'contracts', 'abis');
const INDEX_FILE = path.join(ABI_DIR, 'index.json');

/**
 * Locations of the TypeScript client types that mirror the contract ABIs.
 * Each entry maps a contract name to the file that declares its client
 * interface. Missing files are skipped with a warning so the script still
 * works in repos/checkouts that only ship the ABI JSON.
 */
const CLIENT_TYPE_FILES = [
  path.join(REPO_ROOT, 'apps', 'backend', 'src', 'stellar', 'contract-types.ts'),
  path.join(REPO_ROOT, 'apps', 'backend', 'src', 'stellar', 'contracts.ts'),
  path.join(REPO_ROOT, 'apps', 'backend', 'src', 'stellar', 'client-types.ts'),
];

/** Soroban primitive types considered valid. */
const PRIMITIVE_TYPES = new Set([
  'address', 'bool',
  'i32', 'i64', 'i128', 'i256',
  'u32', 'u64', 'u128', 'u256',
  'string', 'symbol', 'bytes', 'bytesN',
  'void',
]);

// ─── Helpers ──────────────────────────────────────────────────────────────────

let errors = 0;
let warnings = 0;

function pass(msg: string) {
  console.log(`  ✅  ${msg}`);
}

function warn(msg: string) {
  console.warn(`  ⚠️   ${msg}`);
  warnings++;
}

function fail(msg: string) {
  console.error(`  ❌  ${msg}`);
  errors++;
}

function isValidType(typeStr: string, definedTypes: Set<string>): boolean {
  if (!typeStr) return false;
  // Vec<T>
  const vecMatch = typeStr.match(/^Vec<(.+)>$/);
  if (vecMatch) return isValidType(vecMatch[1], definedTypes);
  // Option<T>
  const optMatch = typeStr.match(/^Option<(.+)>$/);
  if (optMatch) return isValidType(optMatch[1], definedTypes);
  // Map<K,V>
  const mapMatch = typeStr.match(/^Map<(.+),\s*(.+)>$/);
  if (mapMatch) return isValidType(mapMatch[1], definedTypes) && isValidType(mapMatch[2], definedTypes);
  return PRIMITIVE_TYPES.has(typeStr) || definedTypes.has(typeStr);
}

/**
 * Extract the set of function names declared in a TypeScript client file.
 * Matches method signatures inside `interface`/`type` blocks, e.g.
 *   transfer(from: string, to: string, amount: bigint): void;
 *   async deposit(params: DepositParams): Promise<void>;
 * Returns a Set of lower-cased function names, or null if the file is absent.
 */
function extractClientFunctionNames(filePath: string): Set<string> | null {
  if (!fs.existsSync(filePath)) return null;
  const src = fs.readFileSync(filePath, 'utf-8');
  const names = new Set<string>();
  // Method-style signatures: `name(...)` optionally preceded by modifiers.
  const methodRe = /^\s*(?:async\s+)?([A-Za-z_$][\w$]*)\s*\(/gm;
  let m: RegExpExecArray | null;
  while ((m = methodRe.exec(src)) !== null) {
    const name = m[1];
    // Skip TS keywords / control-flow constructs that look like calls.
    if (['if', 'for', 'while', 'switch', 'catch', 'function', 'return', 'constructor'].includes(name)) continue;
    names.add(name.toLowerCase());
  }
  return names;
}

/**
 * Compare a contract's ABI function names against the TS client function
 * names. Any ABI function missing from the client (or vice-versa) is a
 * signature mismatch and fails validation.
 */
function validateAgainstClient(contractName: string, abiFunctions: AbiFunction[]): void {
  console.log(`\n🔗  Cross-checking ${contractName} ABI against TS client types …`);

  let clientNames: Set<string> | null = null;
  let clientFile: string | null = null;
  for (const candidate of CLIENT_TYPE_FILES) {
    const names = extractClientFunctionNames(candidate);
    if (names && names.size > 0) {
      clientNames = names;
      clientFile = candidate;
      break;
    }
  }

  if (!clientNames) {
    warn(`No TypeScript client types found for ${contractName}; skipping ABI/client cross-check`);
    return;
  }

  const abiNames = new Set<string>(
    (abiFunctions || [])
      .filter((fn) => fn && typeof fn.name === 'string')
      .map((fn) => fn.name.toLowerCase()),
  );

  let mismatches = 0;
  for (const name of abiNames) {
    if (!clientNames.has(name)) {
      fail(`ABI function "${name}" in ${contractName} is missing from TS client (${path.relative(REPO_ROOT, clientFile || '')})`);
      mismatches++;
    }
  }
  for (const name of clientNames) {
    if (!abiNames.has(name)) {
      fail(`TS client function "${name}" has no matching ABI function in ${contractName}`);
      mismatches++;
    }
  }

  if (mismatches === 0) {
    pass(`ABI/client function names in sync (${abiNames.size} function(s))`);
  }
}

// ─── Validators ───────────────────────────────────────────────────────────────

function validateIndex(indexPath: string): AbiIndex | null {
  console.log('\n📋  Validating index.json …');

  if (!fs.existsSync(indexPath)) {
    fail(`index.json not found at: ${indexPath}`);
    return null;
  }

  let index: AbiIndex;
  try {
    index = JSON.parse(fs.readFileSync(indexPath, 'utf-8'));
  } catch (e) {
    fail(`index.json is not valid JSON: ${(e as Error).message}`);
    return null;
  }

  if (!index.version) fail('index.json missing "version"');
  if (!Array.isArray(index.contracts)) {
    fail('index.json "contracts" must be an array');
    return null;
  }

  for (const entry of index.contracts) {
    if (!entry.name) fail('Contract entry missing "name"');
    if (!entry.file) fail(`Contract "${entry.name}" missing "file"`);
    else {
      const abiPath = path.join(ABI_DIR, entry.file);
      if (!fs.existsSync(abiPath)) {
        fail(`File listed in index not found: ${entry.file}`);
      }
    }
  }

  pass('index.json structure valid');
  return index;
}

function validateAbiFile(contractName: string, filePath: string): void {
  console.log(`\n📄  Validating ${contractName} (${path.basename(filePath)}) …`);

  if (!fs.existsSync(filePath)) {
    fail(`File not found: ${filePath}`);
    return;
  }

  // ── Parse ──────────────────────────────────────────────────────────────────
  let abi: AbiJson;
  try {
    const raw = fs.readFileSync(filePath, 'utf-8');
    abi = JSON.parse(raw);
  } catch (e) {
    fail(`Not valid JSON: ${(e as Error).message}`);
    return;
  }

  // ── Top-level fields ───────────────────────────────────────────────────────
  const required = ['contract_name', 'version', 'network', 'functions', 'types', 'events'];
  for (const key of required) {
    if (!(key in abi)) fail(`Missing required top-level field: "${key}"`);
  }

  if (abi.contract_name !== contractName) {
    fail(`contract_name "${abi.contract_name}" does not match expected "${contractName}"`);
  }

  if (abi.network !== 'stellar/soroban') {
    warn(`network is "${abi.network}", expected "stellar/soroban"`);
  }

  if (!abi.version || !/^\d+\.\d+\.\d+$/.test(abi.version)) {
    fail(`version "${abi.version}" is not a valid semver string`);
  }

  // ── Types ──────────────────────────────────────────────────────────────────
  const definedTypes = new Set<string>(Object.keys(abi.types || {}));

  if (typeof abi.types !== 'object' || Array.isArray(abi.types)) {
    fail('"types" must be an object');
  } else {
    for (const [typeName, typeDef] of Object.entries(abi.types)) {
      if (typeof typeDef !== 'object' || typeDef === null) {
        fail(`Type "${typeName}" must be an object`);
        continue;
      }
      if (!typeDef.fields && !typeDef.enum) {
        fail(`Type "${typeName}" must have either "fields" or "enum"`);
        continue;
      }
      if (typeDef.fields) {
        if (!Array.isArray(typeDef.fields)) {
          fail(`Type "${typeName}" fields must be an array`);
        } else {
          for (const field of typeDef.fields) {
            if (!field.name) fail(`Type "${typeName}" has a field without a name`);
            if (!field.type) fail(`Type "${typeName}" field "${field.name}" missing "type"`);
            else if (!isValidType(field.type, definedTypes)) {
              warn(`Type "${typeName}" field "${field.name}" uses unrecognised type: "${field.type}"`);
            }
          }
        }
      }
      if (typeDef.enum) {
        if (!Array.isArray(typeDef.enum) || typeDef.enum.some((v) => typeof v !== 'string')) {
          fail(`Type "${typeName}" enum must be an array of strings`);
        }
      }
    }
    pass(`types section: ${definedTypes.size} type(s) defined`);
  }

  // ── Functions ──────────────────────────────────────────────────────────────
  if (!Array.isArray(abi.functions)) {
    fail('"functions" must be an array');
  } else {
    const fnNames = new Set<string>();
    for (const fn of abi.functions) {
      if (typeof fn !== 'object' || fn === null) {
        fail('Each function must be an object');
        continue;
      }
      if (!fn.name || typeof fn.name !== 'string') {
        fail('Function missing "name" string');
        continue;
      }
      if (fnNames.has(fn.name)) fail(`Duplicate function name: "${fn.name}"`);
      fnNames.add(fn.name);

      if (!Array.isArray(fn.inputs)) fail(`Function "${fn.name}" missing "inputs" array`);
      if (!Array.isArray(fn.outputs)) fail(`Function "${fn.name}" missing "outputs" array`);

      for (const input of fn.inputs || []) {
        if (!input.name) fail(`Function "${fn.name}" has an input without a name`);
        if (!input.type) fail(`Function "${fn.name}" input "${input.name}" missing "type"`);
        else if (!isValidType(input.type, definedTypes)) {
          warn(`Function "${fn.name}" input "${input.name}" uses unrecognised type: "${input.type}"`);
        }
      }
      for (const output of fn.outputs || []) {
        if (!output.type) fail(`Function "${fn.name}" has an output without "type"`);
        else if (!isValidType(output.type, definedTypes)) {
          warn(`Function "${fn.name}" output uses unrecognised type: "${output.type}"`);
        }
      }
    }
    pass(`functions section: ${fnNames.size} function(s) defined`);

    // ── Cross-check against TS client types (#1290) ──────────────────────────
    validateAgainstClient(contractName, abi.functions);
  }

  // ── Events ─────────────────────────────────────────────────────────────────
  if (!Array.isArray(abi.events)) {
    fail('"events" must be an array');
  } else {
    for (const evt of abi.events) {
      if (!evt.name) fail('Event missing "name"');
      if (!Array.isArray(evt.topics)) fail(`Event "${evt.name}" missing "topics" array`);
    }
    if (abi.events.length > 0) pass(`events section: ${abi.events.length} event(s) defined`);
    else pass('events section: no events (ok)');
  }
}

// ─── Main ─────────────────────────────────────────────────────────────────────

function main(): void {
  console.log('═══════════════════════════════════════════════════════');
  console.log('  scoopdope — Contract ABI Validator');
  console.log(`  ABI directory: ${ABI_DIR}`);
  console.log('═══════════════════════════════════════════════════════');

  if (!fs.existsSync(ABI_DIR)) {
    console.error(`\n❌  ABI directory not found: ${ABI_DIR}`);
    process.exit(1);
  }

  const index = validateIndex(INDEX_FILE);
  if (!index) {
    console.error(`\n❌  Cannot continue without a valid index.json`);
    process.exit(1);
  }

  for (const entry of index.contracts) {
    if (!entry.name || !entry.file) continue;
    validateAbiFile(entry.name, path.join(ABI_DIR, entry.file));
  }

  console.log('\n═══════════════════════════════════════════════════════');
  console.log(`  Result: ${errors} error(s), ${warnings} warning(s)`);
  console.log('═══════════════════════════════════════════════════════');

  if (errors > 0) {
    console.error('\n❌  ABI validation failed. Fix the errors above before merging.');
    process.exit(1);
  }

  console.log('\n✅  All ABIs valid and in sync with the TS client.');
  process.exit(0);
}

main();
