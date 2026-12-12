// One transport per overdub action. All times use the performance.now() clock.
// Timers only wake the transport. They never set the start of the next cycle.
export class PhraseLooper {
  constructor({limit, fromStart, velocityFactor}) {
    this.limit = limit;
    this.fromStart = fromStart;
    this.velocityFactor = velocityFactor;
    this.layers = 0;
    this.notes = [];
    this.voices = new Map();
  }

  add(phrase, closedAt, manual, delay = 0) {
    if (!phrase.length || this.layers >= this.limit) return false;
    const first = phrase[0].time;
    const release = e => Math.min(e.offTime ?? closedAt, closedAt);
    if (!this.layers) {
      // The closing key includes a deliberate rest. With silence detection,
      // use the last release and cap any still-held notes at the cutoff.
      const end = manual ? closedAt : phrase.reduce(
        (latest, e) => Math.max(latest, release(e)), first);
      this.period = Math.max(20, end - first);
      this.origin = closedAt + delay;
    }

    const {origin, period} = this;
    // Keep an offbeat entrance, even when a take crosses the downbeat.
    // With "from start" the first attack always lands on the downbeat.
    const phase = !this.layers || this.fromStart ? 0 : ((first - origin) % period + period) % period;
    const cycle = Math.max(0, Math.ceil((closedAt + delay - origin - phase) / period));
    const start = origin + cycle * period + phase;
    for (const e of phrase) {
      const offset = e.time - first;
      if (offset >= period) break;
      const duration = Math.min(period - offset, Math.max(1, release(e) - e.time));
      this.notes.push({
        note: e.note, channel: e.channel, duration,
        velocity: Math.max(1, Math.min(127, Math.round(e.velocity * this.velocityFactor))),
        start: start + offset, cycle: 0, release: null
      });
    }
    this.layers++;
    return true;
  }

  // Return each event once, including releases across a scheduling window.
  // After suspension, skip missed repetitions instead of replaying a backlog.
  advance(now, through) {
    const due = [];
    let next = Infinity;
    for (const n of this.notes) {
      if (n.release !== null && n.release <= through) {
        due.push({time: n.release, n, on: false});
        n.release = null;
      }
      n.cycle = Math.max(n.cycle, Math.floor((now - n.start) / this.period));
      let at = n.start + n.cycle * this.period;
      while (at <= through) {
        // For a full-cycle note, use the same arithmetic for its release
        // and the next attack. Rounding must never put the release second.
        const following = n.start + (n.cycle + 1) * this.period;
        const end = Math.min(at + n.duration, following);
        if (end > now) {
          due.push({time: at, n, on: true});
          if (end <= through) due.push({time: end, n, on: false});
          else n.release = end;
        }
        n.cycle++;
        at = following;
      }
      next = Math.min(next, at, n.release ?? Infinity);
    }

    // End the previous strike before retriggering a pitch. A late release
    // from an overlapping layer must never silence the newer strike.
    due.sort((a, b) => a.time - b.time || a.on - b.on);
    const events = [];
    for (const {time, n, on} of due) {
      const key = n.channel * 128 + n.note;
      const previous = this.voices.get(key);
      if (on) {
        if (previous) events.push({time, note:n.note, channel:n.channel, velocity:0});
        this.voices.set(key, n);
      } else {
        if (previous !== n) continue;
        this.voices.delete(key);
      }
      events.push({time, note:n.note, channel:n.channel, velocity:on ? n.velocity : 0});
    }
    return {events, next};
  }
}
