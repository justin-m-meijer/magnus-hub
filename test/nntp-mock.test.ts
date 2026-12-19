import assert from 'node:assert/strict';
import { connect, type Socket } from 'node:net';
import { after, describe, test } from 'node:test';
import { newsgroups, startMockNntp, wildmat } from '../mock/nntp.ts';

const mock = startMockNntp(11219);
const plain = startMockNntp(11220, { noOver: true });
after(() => { mock.server.close(); plain.server.close(); });

/** A tiny line client: send a command, read one status line or a dot-terminated block. */
async function session(port: number) {
  const sock: Socket = connect(port, '127.0.0.1');
  sock.setEncoding('utf8');
  let buf = '';
  const waiters: (() => void)[] = [];
  sock.on('data', (c: string) => { buf += c; waiters.splice(0).forEach((w) => w()); });
  const until = async (done: () => boolean) => { while (!done()) await new Promise<void>((r) => waiters.push(r)); };
  const readLine = async () => { await until(() => buf.includes('\r\n')); const i = buf.indexOf('\r\n'); const l = buf.slice(0, i); buf = buf.slice(i + 2); return l; };
  const readBlock = async () => {
    const rows: string[] = [];
    for (;;) { const l = await readLine(); if (l === '.') return rows; rows.push(l.startsWith('..') ? l.slice(1) : l); }
  };
  const cmd = async (c: string, multi = false) => {
    sock.write(`${c}\r\n`);
    const status = await readLine();
    const code = Number(status.slice(0, 3));
    return { status, code, rows: multi && code < 300 ? await readBlock() : [] };
  };
  const greeting = await readLine();
  return { greeting, cmd, close: () => sock.destroy() };
}

async function login(port: number) {
  const s = await session(port);
  assert.equal((await s.cmd('AUTHINFO USER mock')).code, 381);
  assert.equal((await s.cmd('AUTHINFO PASS mock-pass')).code, 281);
  return s;
}

describe('mock NNTP server', () => {
  test('groups are stable and their numbers add up', () => {
    const a = newsgroups(0), b = newsgroups(0);
    assert.deepEqual(a, b);
    for (const g of a) {
      if (!g.articles.length) continue;
      assert.equal(g.articles[0]!.number, g.low);
      assert.equal(g.articles.at(-1)!.number, g.high);
      assert.equal(new Set(g.articles.map((x) => x.messageId)).size, g.articles.length);
    }
  });

  test('greets, asks for auth, refuses a wrong password', async () => {
    const s = await session(11219);
    assert.match(s.greeting, /^200 /);
    assert.equal((await s.cmd('LIST ACTIVE', true)).code, 480);
    await s.cmd('AUTHINFO USER mock');
    assert.equal((await s.cmd('AUTHINFO PASS nope')).code, 481);
    s.close();
  });

  test('LIST ACTIVE with and without a wildmat', async () => {
    const s = await login(11219);
    const all = await s.cmd('LIST ACTIVE', true);
    assert.equal(all.code, 215);
    assert.ok(all.rows.length >= 15);
    for (const r of all.rows) assert.match(r, /^\S+ \d+ \d+ [ynm]$/);
    const bin = await s.cmd('LIST ACTIVE alt.binaries.*', true);
    assert.ok(bin.rows.length > 5 && bin.rows.every((r) => r.startsWith('alt.binaries.')));
    assert.ok(wildmat('alt.*,!alt.binaries.*', 'alt.test'));
    assert.ok(!wildmat('alt.*,!alt.binaries.*', 'alt.binaries.linux'));
    s.close();
  });

  test('GROUP then OVER returns tab-separated overview lines', async () => {
    const s = await login(11219);
    const g = await s.cmd('GROUP alt.binaries.linux');
    const [, count, low, high] = g.status.split(' ').map(Number);
    assert.equal(g.code, 211);
    assert.ok(count! > 100 && high! - low! + 1 === count);
    const over = await s.cmd(`OVER ${high! - 99}-${high}`, true);
    assert.equal(over.code, 224);
    assert.equal(over.rows.length, 100);
    const f = over.rows[0]!.split('\t');
    assert.equal(f.length, 9);
    assert.match(f[1]!, /yEnc \(\d+\/\d+\)$/);
    assert.match(f[4]!, /^<.+@mock\.nzb\.magnus>$/);
    assert.ok(Number(f[6]) > 0);
    assert.equal((await s.cmd('GROUP alt.nope')).code, 411);
    s.close();
  });

  test('without OVER, XHDR still gives every field the NZB needs', async () => {
    const s = await login(11220);
    const g = await s.cmd('GROUP alt.binaries.movies');
    const high = Number(g.status.split(' ')[3]);
    assert.equal((await s.cmd(`XOVER ${high - 9}-${high}`, true)).code, 500);
    for (const field of ['Subject', 'From', 'Date', 'Message-ID', ':bytes']) {
      const r = await s.cmd(`XHDR ${field} ${high - 9}-${high}`, true);
      assert.equal(r.code, 221, field);
      assert.equal(r.rows.length, 10, field);
    }
    s.close();
  });

  test('never serves bodies, and counts who asked', async () => {
    const s = await login(11219);
    await s.cmd('GROUP alt.test');
    assert.equal((await s.cmd('BODY 1')).code, 430);
    assert.equal(mock.bodyRequests(), 1);
    s.close();
  });
});
