// Minimal fake NNTP server (RFC 3977 + the common extensions newsreaders use). Plain TCP only:
// the app's TLS path is the system's, and a mock certificate would only test the trust prompt.
// Serves headers, never bodies: BODY/ARTICLE answer 430 and are counted, so tests can prove
// a client never downloads article bodies.
import { createServer, type Server, type Socket } from 'node:net';

export interface MockArticle {
  number: number;
  subject: string;
  from: string;
  /** ms since epoch */
  date: number;
  messageId: string;
  bytes: number;
  lines: number;
}

export interface MockGroup {
  name: string;
  /** Lowest and highest article number. */
  low: number;
  high: number;
  /** 'y' posting allowed, 'n' not, 'm' moderated. */
  status: 'y' | 'n' | 'm';
  articles: MockArticle[];
}

// Openly licensed or freely distributable things only, as in the Newznab mock.
const POSTS: { group: string; name: string; files: number; segments: number; segBytes: number; poster: string }[] = [
  { group: 'alt.binaries.linux', name: 'Debian.13.2.amd64.DVD-ISO', files: 4, segments: 24, segBytes: 716_800, poster: 'debian-cd <cd@debian.example>' },
  { group: 'alt.binaries.linux', name: 'Fedora.Workstation.41.x86_64', files: 3, segments: 18, segBytes: 716_800, poster: 'fedora <iso@fedora.example>' },
  { group: 'alt.binaries.linux', name: 'Ubuntu.24.04.3.Desktop.amd64', files: 5, segments: 20, segBytes: 716_800, poster: 'ubuntu <iso@ubuntu.example>' },
  { group: 'alt.binaries.movies', name: 'Sintel.2010.1080p.BluRay.x264-BLENDER', files: 6, segments: 30, segBytes: 768_000, poster: 'blender <films@blender.example>' },
  { group: 'alt.binaries.movies', name: 'Big.Buck.Bunny.2008.2160p.BluRay.x264-OPEN', files: 6, segments: 30, segBytes: 768_000, poster: 'blender <films@blender.example>' },
  { group: 'alt.binaries.movies', name: 'Tears.of.Steel.2012.1080p.WEB-DL.x265-MANGO', files: 4, segments: 26, segBytes: 768_000, poster: 'mango <tos@blender.example>' },
  { group: 'alt.binaries.sounds.flac', name: 'Musopen.Chopin.Nocturnes.FLAC', files: 3, segments: 12, segBytes: 512_000, poster: 'musopen <upload@musopen.example>' },
  { group: 'alt.binaries.ebook', name: 'Project.Gutenberg.Classics.Pack.EPUB', files: 2, segments: 4, segBytes: 384_000, poster: 'pg <books@gutenberg.example>' },
  { group: 'alt.binaries.comics', name: 'Pepper.and.Carrot.Episodes.1-38.CBZ', files: 3, segments: 8, segBytes: 512_000, poster: 'david <comics@peppercarrot.example>' },
];

const TEXT_GROUPS = ['comp.lang.swift', 'comp.os.linux.misc', 'news.software.readers', 'alt.test'];
const EXTRA_BINARY_GROUPS = ['alt.binaries.test', 'alt.binaries.tv', 'alt.binaries.hdtv', 'alt.binaries.games', 'alt.binaries.cd.image', 'alt.binaries.sounds.mp3'];

/** Stable groups: same `now`, same articles. Each post repeats `rounds` times, a day apart. */
export function newsgroups(now = Date.now(), rounds = 8): MockGroup[] {
  const groups = new Map<string, MockGroup>();
  const get = (name: string, status: MockGroup['status'] = 'y') => {
    let g = groups.get(name);
    if (!g) {
      // Big, uneven article numbers like real servers; low > 1 because old articles expired.
      const base = 3_000_000 + (hash(name) % 900_000);
      g = { name, low: base, high: base - 1, status, articles: [] };
      groups.set(name, g);
    }
    return g;
  };
  for (const name of EXTRA_BINARY_GROUPS) get(name);
  for (const name of TEXT_GROUPS) get(name, name === 'news.software.readers' ? 'm' : 'y');

  // Oldest first, so article numbers grow with time (a later post index is an hour older).
  for (let round = rounds - 1; round >= 0; round--) {
    for (const [p, post] of [...POSTS.entries()].reverse()) {
      const g = get(post.group);
      const posted = now - round * 86_400_000 - p * 3_600_000;
      const tag = `${post.name}${round ? `.r${round}` : ''}`;
      for (let f = 1; f <= post.files; f++) {
        const ext = f === post.files ? 'par2' : `part${String(f).padStart(2, '0')}.rar`;
        const file = `${post.name}.${ext}`;
        // The last file of every third round is missing its final segment: an incomplete post.
        const segs = round % 3 === 2 && f === post.files ? post.segments - 1 : post.segments;
        for (let s = 1; s <= segs; s++) {
          g.high += 1;
          const bytes = s === post.segments ? Math.round(post.segBytes * 0.4) : post.segBytes;
          g.articles.push({
            number: g.high,
            subject: `${tag} [${pad(f, post.files)}/${post.files}] - "${file}" yEnc (${s}/${post.segments})`,
            from: post.poster,
            date: posted + f * 1000 + s * 10,
            messageId: `<${hash(`${tag}|${f}|${s}`).toString(36)}.${s}of${post.segments}@mock.nzb.magnus>`,
            bytes,
            lines: Math.ceil(bytes / 128),
          });
        }
      }
    }
  }
  // A few text posts so text groups are not empty.
  for (const name of TEXT_GROUPS) {
    const g = get(name);
    for (let i = 0; i < 25; i++) {
      g.high += 1;
      g.articles.push({ number: g.high, subject: `Re: Question ${i + 1} about ${name}`, from: `reader${i % 5} <r${i % 5}@example.org>`,
        date: now - (25 - i) * 3_600_000, messageId: `<t${i}.${hash(name).toString(36)}@example.org>`, bytes: 1800 + i * 13, lines: 30 + i });
    }
  }
  for (const g of groups.values()) if (g.articles.length === 0) g.high = g.low - 1;
  return [...groups.values()].sort((a, b) => a.name.localeCompare(b.name));
}

function pad(n: number, of: number) { return String(n).padStart(String(of).length, '0'); }

function hash(s: string) {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
  return h >>> 0;
}

/** RFC 3977 wildmat, enough for LIST ACTIVE patterns: `*`, `?`, `,` alternatives and `!` negation. */
export function wildmat(pattern: string, name: string) {
  let match = false;
  for (const part of pattern.split(',')) {
    const neg = part.startsWith('!');
    const p = neg ? part.slice(1) : part;
    const re = new RegExp(`^${p.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`);
    if (re.test(name)) match = !neg;
  }
  return match;
}

export interface MockNntpOptions {
  user?: string;
  pass?: string;
  /** Answer OVER/XOVER with 500, to exercise the XHDR fallback. */
  noOver?: boolean;
  /** The reply to OVER/XOVER when noOver is set (default "500 command not recognized"). Some
   *  providers use other codes, such as "502 Unrecognized command". */
  noOverReply?: string;
  /** Like many providers: after this long without a command, say "400 Idle timeout" and hang up. */
  idleTimeoutMs?: number;
  /** Refuse XPAT ("500 command not recognized"), as many providers do. */
  noXpat?: boolean;
  /** Drop the connection without a reply on every n-th OVER/XOVER (server-wide), as a provider
   *  that resets connections does. */
  dropEveryOver?: number;
  /** Verbs this server does not know at all: it answers "400 Unrecognized command" and hangs up,
   *  as NewsgroupDirect does for OVER, HDR and XPAT. */
  hangUpOn?: string[];
  now?: number;
}

export interface MockNntp {
  server: Server;
  groups: MockGroup[];
  /** Every command received, upper-cased verb first, for tests. */
  log: string[];
  /** BODY/ARTICLE/HEAD requests: a header-only client keeps this at 0. */
  bodyRequests: () => number;
}

export function startMockNntp(port: number, opts: MockNntpOptions = {}): MockNntp {
  const user = opts.user ?? 'mock', pass = opts.pass ?? 'mock-pass';
  const groups = newsgroups(opts.now);
  const byName = new Map(groups.map((g) => [g.name, g]));
  const log: string[] = [];
  let bodies = 0, overs = 0;

  const server = createServer((sock: Socket) => {
    sock.setEncoding('utf8');
    let buf = '', authed = false, pendingUser: string | null = null;
    let group: MockGroup | null = null;
    const line = (s: string) => sock.write(`${s}\r\n`);
    const block = (first: string, rows: string[]) => {
      // Dot-stuffing: a line that starts with "." gets another one.
      sock.write(`${first}\r\n${rows.map((r) => (r.startsWith('.') ? `.${r}` : r)).join('\r\n')}${rows.length ? '\r\n' : ''}.\r\n`);
    };
    const range = (arg: string | undefined, g: MockGroup): [number, number] | null => {
      if (!arg) return null;
      const m = /^(\d+)(-(\d*))?$/.exec(arg);
      if (!m) return null;
      const a = Number(m[1]);
      const b = m[2] ? (m[3] ? Number(m[3]) : g.high) : a;
      return [a, b];
    };
    const inRange = (g: MockGroup, r: [number, number]) => g.articles.filter((a) => a.number >= r[0] && a.number <= r[1]);

    line('200 NZB Magnus mock news server ready (posting ok)');
    if (opts.idleTimeoutMs) {
      sock.setTimeout(opts.idleTimeoutMs, () => { line('400 Idle timeout, closing connection'); sock.end(); });
    }

    sock.on('data', (chunk: string) => {
      buf += chunk;
      let i: number;
      while ((i = buf.indexOf('\r\n')) >= 0) {
        const raw = buf.slice(0, i);
        buf = buf.slice(i + 2);
        const [verbRaw = '', ...args] = raw.trim().split(/\s+/);
        const verb = verbRaw.toUpperCase();
        log.push(verb === 'AUTHINFO' && args[0]?.toUpperCase() === 'PASS' ? 'AUTHINFO PASS ****' : [verb, ...args].join(' '));

        if (verb === 'QUIT') { line('205 bye'); sock.end(); return; }
        if (opts.hangUpOn?.includes(verb)) { line('400 Unrecognized command'); sock.end(); return; }
        if (verb === 'CAPABILITIES') { block('101 Capability list:', ['VERSION 2', 'READER', 'AUTHINFO USER', 'OVER', 'HDR', 'LIST ACTIVE NEWSGROUPS OVERVIEW.FMT']); continue; }
        if (verb === 'MODE' && args[0]?.toUpperCase() === 'READER') { line('200 reader mode'); continue; }
        if (verb === 'DATE') { line(`111 ${new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)}`); continue; }
        if (verb === 'AUTHINFO') {
          const sub = args[0]?.toUpperCase();
          if (sub === 'USER') { pendingUser = args[1] ?? ''; line('381 password required'); continue; }
          if (sub === 'PASS') {
            if (pendingUser === user && args[1] === pass) { authed = true; line('281 authentication accepted'); }
            else { line('481 authentication failed'); }
            pendingUser = null;
            continue;
          }
          line('501 syntax error'); continue;
        }
        if (!authed) { line('480 authentication required'); continue; }

        switch (verb) {
          case 'LIST': {
            const kw = (args[0] ?? 'ACTIVE').toUpperCase();
            if (kw === 'OVERVIEW.FMT') { block('215 order of fields', ['Subject:', 'From:', 'Date:', 'Message-ID:', 'References:', ':bytes', ':lines', 'Xref:full']); break; }
            if (kw === 'NEWSGROUPS') { block('215 descriptions follow', groups.map((g) => `${g.name}\tMock ${g.name.includes('binaries') ? 'binaries' : 'discussion'} group`)); break; }
            if (kw !== 'ACTIVE') { line('501 unknown list keyword'); break; }
            const pat = args[1];
            block('215 list of newsgroups follows', groups.filter((g) => !pat || wildmat(pat, g.name)).map((g) => `${g.name} ${g.high} ${g.low} ${g.status}`));
            break;
          }
          case 'GROUP': {
            const g = byName.get(args[0] ?? '');
            if (!g) { line('411 no such newsgroup'); break; }
            group = g;
            line(`211 ${g.articles.length} ${g.low} ${g.high} ${g.name}`);
            break;
          }
          case 'OVER': case 'XOVER': {
            if (opts.dropEveryOver && ++overs % opts.dropEveryOver === 0) { sock.destroy(); return; }
            if (opts.noOver) { line(opts.noOverReply ?? '500 command not recognized'); break; }
            if (!group) { line('412 no newsgroup selected'); break; }
            const r = range(args[0], group);
            if (!r) { line('501 syntax error'); break; }
            const rows = inRange(group, r).map((a) =>
              [a.number, a.subject, a.from, new Date(a.date).toUTCString().replace('GMT', '+0000'), a.messageId, '', a.bytes, a.lines, `Xref: mock ${group!.name}:${a.number}`].join('\t'));
            if (rows.length === 0) { line('423 no articles in that range'); break; }
            block('224 overview information follows', rows);
            break;
          }
          case 'XPAT': {
            if (opts.noXpat) { line('500 command not recognized'); break; }
            if (!group) { line('412 no newsgroup selected'); break; }
            const field = (args[0] ?? '').toLowerCase();
            const r = range(args[1], group);
            const pats = args.slice(2);
            if (field !== 'subject' || !r || !pats.length) { line('501 syntax error'); break; }
            // RFC 2980 wildmat with * ? and [classes], case-sensitive like real servers.
            const res = pats.map((p) => new RegExp(`^${p.replace(/[.+^${}()|\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`));
            const rows = inRange(group, r).filter((a) => res.some((re) => re.test(a.subject))).map((a) => `${a.number} ${a.subject}`);
            block('221 header follows', rows);
            break;
          }
          case 'HDR': case 'XHDR': {
            if (!group) { line('412 no newsgroup selected'); break; }
            const field = (args[0] ?? '').toLowerCase();
            const r = range(args[1], group);
            if (!r) { line('501 syntax error'); break; }
            const pick = (a: MockArticle): string | null => {
              switch (field) {
                case 'subject': return a.subject;
                case 'from': return a.from;
                case 'date': return new Date(a.date).toUTCString().replace('GMT', '+0000');
                case 'message-id': return a.messageId;
                case ':bytes': case 'bytes': return String(a.bytes);
                case ':lines': case 'lines': return String(a.lines);
                default: return null;
              }
            };
            const rows = inRange(group, r).map((a) => `${a.number} ${pick(a) ?? ''}`);
            block(`${verb === 'HDR' ? 225 : 221} headers follow`, rows);
            break;
          }
          case 'STAT': {
            // Articles of the mock indexer's NZBs: by release, all there, a tenth gone, or mostly gone.
            const id = (args[0] ?? '').replace(/^<|>$/g, '');
            const m = /^(.+)\.(\d+)@nzb\.mock$/.exec(id);
            const known = groups.some((g) => g.articles.some((a) => a.messageId === `<${id}>`));
            let ok = known;
            if (m) {
              const kind = hash(m[1]!) % 3, n = Number(m[2]);
              ok = kind === 0 ? n % 4 === 0 : kind === 1 ? n % 10 !== 0 : true;
            }
            line(ok ? `223 0 <${id}>` : '430 no such article');
            break;
          }
          case 'BODY': case 'ARTICLE': case 'HEAD':
            bodies += 1;
            line('430 no such article (the mock serves headers only)');
            break;
          default:
            line('500 command not recognized');
        }
      }
    });
    sock.on('error', () => {});
  });
  server.listen(port, '127.0.0.1');
  return { server, groups, log, bodyRequests: () => bodies };
}
