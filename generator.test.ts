import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';

const fixture = async (t: TestContext) => {
 const root = await fs.mkdtemp(join(tmpdir(), 'ayako-shards-'));
 t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 5 }));
 const cwd = join(root, 'Database');
 const src = join(root, 'Service', 'src');
 await fs.mkdir(join(cwd, 'prisma'), { recursive: true });
 await fs.mkdir(src, { recursive: true });

 const env = { ...process.env };
 env.CHECKPOINT_DISABLE = '1';
 const run = (...args: string[]) =>
  execFileSync(process.execPath, [join(import.meta.dirname, 'generator.ts'), ...args], {
   cwd,
   env,
   stdio: 'pipe',
  });
 const write = (name: string, content: string) => fs.writeFile(join(src, name), content);
 const read = (name: string) => fs.readFile(join(src, name), 'utf8');
 const gathered = () => fs.readFile(join(cwd, 'prisma', 'schema.prisma'), 'utf8');
 return { run, write, read, gathered };
};

const header = '//#region IGNORE\n\ndatasource db {\n provider = "postgresql"\n}\n\n';
const end = '//#endregion\n\n';

test('formats each shard after syncing its dependencies and leaves the combined file alone', async (t) => {
 const { run, read, write, gathered } = await fixture(t);
 await write('users.prisma', `${header}${end}model User {\nid Int @id\nstate State\n}\n`);
 await write('states.prisma', `${header}${end}enum State {\nactive\n}\n`);
 run();
 const before = await gathered();
 run('--format-shards');
 const users = await read('users.prisma');
 const states = await read('states.prisma');
 assert.match(users, /enum State \{\r?\n {2}active[\s\S]*\/\/#endregion/);
 assert.match(users, /model User \{\r?\n {2}id\s+Int\s+@id/);
 assert.match(states, /\/\/#endregion\s+enum State \{\r?\n {2}active/);
 assert.equal(await gathered(), before);
});

test('refreshes recursive relations and enums without changing gathered output', async (t) => {
 const { run, read, write, gathered } = await fixture(t);
 const user = 'model User {\n id Int @id\n posts Post[]\n // unused Removed\n}\n';
 const post = 'model Post {\n id Int @id\n user User?\n status Status\n}\n';
 const status = 'enum Status {\n draft\n published\n}\n';
 const stale = 'model Post {\n id Int @id\n}\n\nenum Removed {\n old\n}\n\n';
 const crlf = (text: string) => text.replaceAll('\n', '\r\n');
 await write('users.prisma', crlf(header + stale + end + user));
 await write('posts.prisma', header + end + post);
 await write('status.prisma', header + end + status);
 run();
 const before = await gathered();
 run('--sync-shards');
 const synced = await read('users.prisma');
 assert.ok(synced.startsWith(crlf(header)));
 assert.ok(synced.endsWith(crlf(end + user)));
 assert.ok(synced.includes(crlf(post)));
 assert.ok(synced.includes(crlf(status)));
 assert.equal(synced.match(/model User/g)?.length, 1);
 assert.doesNotMatch(synced, /enum Removed/);
 assert.ok((await read('posts.prisma')).includes(user));
 assert.equal(await read('status.prisma'), header + end + status);
 assert.equal(await gathered(), before);
 run('--sync-shards');
 assert.equal(await read('users.prisma'), synced);
 run();
 assert.equal(await gathered(), before);
});

test('reports misspelled field types before updating any shard', async (t) => {
 const { run, read, write } = await fixture(t);
 const original = `${header}${end}model User {\n status Status\n}\n`;
 await write('users.prisma', original);
 await write('status.prisma', `${header}${end}enum Status {\n draft\n}\n`);
 await write('bad.prisma', `${header}${end}model Post {\n user Usre?\n}\n`);
 assert.throws(() => run('--sync-shards'), /bad\.prisma.*Post\.user.*Usre/);
 assert.equal(await read('users.prisma'), original);
});

test('refreshes changed definitions and drops copies when the last reference disappears', async (t) => {
 const { run, read, write } = await fixture(t);
 const user = 'model User {\n id Int @id\n state State?\n history State[]\n}\n';
 const state = 'enum State {\n active\n}\n';
 await write('users.prisma', header + end + user);
 await write('state.prisma', header + end + state);
 run('--sync-shards');
 const updated = state.replace('active', 'active\n archived');
 await write('state.prisma', header + end + updated);
 run('--sync-shards');
 assert.equal(await read('users.prisma'), `${header}${updated}\n${end}${user}`);
 const plain = 'model User {\n id Int @id\n}\n';
 await write('users.prisma', (await read('users.prisma')).replace(user, plain));
 run('--sync-shards');
 assert.equal(await read('users.prisma'), header + end + plain);
});
