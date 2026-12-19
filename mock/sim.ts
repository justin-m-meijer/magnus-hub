// A tiny download simulator shared by both mock servers.
export interface SimJob {
  id: string;
  name: string;
  cat: string;
  prio: number; // -1..2 (SAB scale)
  size: number; // bytes
  done: number;
  paused: boolean;
  pp: number; // seconds of post-processing left
  addedAt: number;
}
export interface SimHist { id: string; name: string; cat: string; size: number; ok: boolean; at: number; secs: number; pp?: boolean }

const NAMES = [
  'Ubuntu.24.04.3.Desktop.amd64', 'Big.Buck.Bunny.2008.2160p.HDR', 'Sintel.2010.1080p.BluRay',
  'Blender.Open.Movie.Collection', 'Debian.13.DVD.ISO', 'Tears.of.Steel.2012.4K', 'LibreOffice.25.8.macOS',
  'Cosmos.Laundromat.2015.2160p', 'Fedora.Workstation.41.x86_64', 'Spring.2019.1080p.WEB-DL', 'Project.Gutenberg.Classics.EPUB',
  'Agent.327.2017.1080p', 'Musopen.Chopin.Nocturnes.FLAC',
];

export class Sim {
  jobs: SimJob[] = [];
  hist: SimHist[] = [];
  paused = false;
  /** What SABnzbd shows under Warnings (and NZBGet in its log). */
  warnings = [
    { text: 'Too little diskspace forcing PAUSE', error: false, at: Date.now() - 20 * 60_000 },
    { text: 'Failed login for server news.example.com', error: true, at: Date.now() - 5 * 60_000 },
  ];
  /** A timed pause: ms since epoch when it resumes, 0 for none. */
  resumeAt = 0;
  pauseFor(minutes: number) { this.paused = true; this.resumeAt = minutes > 0 ? Date.now() + minutes * 60_000 : 0; }
  resume() { this.paused = false; this.resumeAt = 0; }
  limit = 0; // bytes/s, 0 = none
  /** New downloads keep arriving; off for an idle server (empty queue). */
  keepAlive = true;
  line = 48 * 1024 * 1024; // simulated line speed
  speed = 0;
  private seq = 0;
  /** Where this server starts in NAMES, so two mock servers don't show the same downloads. */
  private next: number;
  constructor(private prefix: string, seed = 4, offset = 0) {
    this.next = offset;
    for (let i = 0; i < seed; i++) this.add(this.nextName(), i % 2 ? 'movies' : 'software');
    if (offset === 0) {
      this.hist.push({ id: this.nextId(), name: 'Elephants.Dream.2006.1080p', cat: 'movies', size: 1.2e9, ok: true, at: Date.now() - 3600e3, secs: 41 });
      this.hist.push({ id: this.nextId(), name: 'Broken.Upload.Incomplete', cat: 'software', size: 3.4e8, ok: false, at: Date.now() - 7200e3, secs: 12 });
    } else {
      this.hist.push({ id: this.nextId(), name: 'Caminandes.Llamigos.2016.1080p', cat: 'movies', size: 6.4e8, ok: true, at: Date.now() - 5400e3, secs: 22 });
      this.hist.push({ id: this.nextId(), name: 'Old.Upload.Missing.Blocks', cat: 'software', size: 4.1e8, ok: false, at: Date.now() - 9000e3, secs: 35 });
    }
    setInterval(() => this.step(1), 1000).unref();
  }
  private nextName() {
    const n = NAMES[this.next % NAMES.length]!;
    this.next += 1;
    return n;
  }
  nextId() { return this.prefix === 'SABnzbd_nzo_' ? `${this.prefix}${(++this.seq).toString(36)}${Math.random().toString(36).slice(2, 6)}` : String(++this.seq); }
  add(name: string, cat = '', prio = 0, paused = false) {
    const job: SimJob = { id: this.nextId(), name, cat, prio, size: (0.4 + Math.random() * 4) * 1e9, done: 0, paused, pp: 6, addedAt: Date.now() };
    this.jobs.push(job);
    this.sort();
    return job;
  }
  sort() { this.jobs.sort((a, b) => b.prio - a.prio); }
  active() {
    if (this.paused && this.resumeAt && Date.now() >= this.resumeAt) this.resume();
    return this.jobs.find((j) => !j.paused && j.done < j.size && (!this.paused || j.prio >= 2)); }
  step(dt: number) {
    const cap = this.limit > 0 ? Math.min(this.limit, this.line) : this.line;
    const j = this.active();
    this.speed = j ? cap * (0.85 + Math.random() * 0.15) : 0;
    if (j) j.done = Math.min(j.size, j.done + this.speed * dt);
    for (const x of [...this.jobs]) {
      if (x.done >= x.size) {
        x.pp -= dt;
        if (x.pp <= 0) {
          this.jobs = this.jobs.filter((y) => y !== x);
          this.hist.unshift({ id: x.id, name: x.name, cat: x.cat, size: x.size, ok: Math.random() > 0.15, at: Date.now(), secs: Math.round((Date.now() - x.addedAt) / 1000) });
        }
      }
    }
    // keep the demo alive
    if (this.keepAlive && this.jobs.length < 2) this.add(this.nextName(), this.next % 2 ? 'movies' : 'software');
  }
  move(id: string, pos: number) {
    const i = this.jobs.findIndex((j) => j.id === id);
    if (i < 0) return;
    const [j] = this.jobs.splice(i, 1);
    this.jobs.splice(Math.max(0, Math.min(pos, this.jobs.length)), 0, j!);
  }
}
