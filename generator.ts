import fs from 'fs/promises';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { glob } from 'glob';

const baseContent = `generator client {
  provider = "prisma-client-js"
  output   = "../src"

  engineType             = "binaries"
  runtime                = "nodejs"
  moduleFormat           = "esm"
  generatedFileExtension = "ts"
  importFileExtension    = "js"
}

datasource db {
  provider = "postgresql"
}`;

const paths = (await glob('../Service/src/**/*.prisma')).sort();
const shards = await Promise.all(
 paths.map(async (path) => ({ path, content: await fs.readFile(path, 'utf-8') })),
);

const gather = async () => {
 const dynContent = shards
  .map(({ content }) => content.split('//#endregion')[1].trim())
  .join('\n\n');
 const finishedContent = `${baseContent.trim()}

//#region Models

${dynContent.trim()}

//#endregion`;

 await fs.writeFile('./prisma/schema.prisma', finishedContent);
};

const scalars = new Set([
 'String',
 'Boolean',
 'Int',
 'BigInt',
 'Float',
 'Decimal',
 'DateTime',
 'Json',
 'Bytes',
 'Unsupported',
]);
const region = /^([ \t]*\/\/#region IGNORE[ \t]*\r?\n)([\s\S]*?)^[ \t]*\/\/#endregion\b/m;
const declaration =
 /^[ \t]*(model|enum)[ \t]+(\w+)[ \t]*\{[\s\S]*?^[ \t]*\}[ \t]*(?:\/\/[^\r\n]*)?/gm;
const field = /^[ \t]*(\w+)[ \t]+(\w+)/gm;

const syncShards = async () => {
 const types = new Map<
  string,
  { path: string; source: string; dependencies: Map<string, string> }
 >();

 // Only the declarations gathered into the combined schema own their definitions.
 const files = shards.map(({ path, content }) => {
  const match = region.exec(content);
  if (!match) throw new Error(`${path}: missing IGNORE region`);
  const [block, start, ignored] = match;
  const body = content.slice(match.index + block.length);
  const names = new Set<string>();

  for (const [source, kind, name] of body.matchAll(declaration)) {
   const existing = types.get(name);
   if (existing) throw new Error(`${path}: ${name} already declared in ${existing.path}`);
   const dependencies = new Map<string, string>();
   if (kind === 'model') {
    for (const [, key, type] of source.slice(source.indexOf('{') + 1).matchAll(field)) {
     if (!scalars.has(type)) dependencies.set(key, type);
    }
   }
   types.set(name, { path, source, dependencies });
   names.add(name);
  }
  return { path, content, names, ignored, offset: match.index + start.length };
 });

 const updates = files.map(({ path, content, names, ignored, offset }) => {
  const copies: string[] = [];
  // Set iteration visits newly added dependencies once, even for two-way relations.
  for (const name of names) {
   const owner = types.get(name)!;
   for (const [key, type] of owner.dependencies) {
    if (names.has(type)) continue;
    const dependency = types.get(type);
    if (!dependency) {
     throw new Error(`${owner.path}: ${name}.${key} references unknown type ${type}`);
    }
    names.add(type);
    copies.push(dependency.source);
   }
  }

  const header = ignored.replace(declaration, '');
  if (!copies.length && header === ignored) return { path, content, result: content };
  const lines = [header.trimEnd(), ...copies].filter(Boolean).join('\n\n');
  const newline = content.includes('\r\n') ? '\r\n' : '\n';
  const replacement = lines ? `${lines}\n\n`.replace(/\r?\n/g, newline) : '';
  const result = content.slice(0, offset) + replacement + content.slice(offset + ignored.length);
  return { path, content, result };
 });

 await Promise.all(
  updates
   .filter(({ content, result }) => content !== result)
   .map(({ path, result }) => fs.writeFile(path, result)),
 );
};

const formatShards = async () => {
 // Prisma validates each file independently before formatting it.
 await syncShards();
 const prisma = fileURLToPath(
  new URL('build/index.js', import.meta.resolve('prisma/package.json')),
 );
 for (const path of paths) {
  execFileSync(process.execPath, [prisma, 'format', '--schema', path], { stdio: 'inherit' });
 }
};

if (process.argv.includes('--format-shards')) await formatShards();
else if (process.argv.includes('--sync-shards')) await syncShards();
else await gather();
