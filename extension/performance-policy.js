class PerformancePolicy {
  constructor(deadlineMs) { this.deadlineMs=deadlineMs; this.slowCount=0; this.slow=false; }
  add(ms) {
    if (!Number.isFinite(ms) || ms < 0) return;
    this.slowCount = ms > this.deadlineMs ? this.slowCount + 1 : 0;
    this.slow = this.slowCount >= 2;
  }
}
class VideoLoadPolicy {
  constructor() {
    this.reduced = false;
    this.bad = 0;
    this.good = 0;
  }

  add(coverage) {
    if (!Number.isFinite(coverage)) return;
    this.bad = coverage < 0.9 ? this.bad + 1 : 0;
    this.good = coverage >= 0.98 ? this.good + 1 : 0;
    if (!this.reduced && this.bad >= 2) {
      this.reduced = true;
      return true;
    }
    if (this.reduced && this.good >= 8) {
      this.reduced = false;
      return false;
    }
  }
}

if (typeof module !== 'undefined') module.exports={ PerformancePolicy, VideoLoadPolicy };
